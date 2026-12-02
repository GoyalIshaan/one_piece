import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type EventBus,
	newId,
	type Report,
	type Run,
	type TrustService,
} from "@one-piece/core";

export type CloseoutNomination =
	| {
		readonly nominatedFindingId: string;
		readonly nominatedRevision: number;
		readonly autoNominated: boolean;
		readonly partialFallback?: boolean;
	}
	| {
		readonly nominatedFindingId?: never;
		readonly nominatedRevision?: never;
		readonly autoNominated: false;
		readonly partialFallback?: never;
	};

export type CloseoutResult = {
	readonly reportPath: string;
	readonly report: Report;
} & CloseoutNomination;

/**
 * Honest Final Closeout Controller:
 * 1. Drains pending verifications and prefers explicit nomination or `bestVerifiedFinding()`.
 * 2. If zero `accepted` findings exist, optionally falls back to `bestPartialScoredFinding()`
 *    (`score > 0` frozen verified snapshot only, tagged `partialFallback: true` while keeping
 *    `status: "rejected"` so `falseCertification` stays strictly honest). Never fabricates or
 *    blindly merges unverified branches at closeout.
 */
export class CloseoutController {
	private readonly runId: string;
	private readonly runDir: string;
	private readonly bus: EventBus;
	private readonly trust: TrustService;

	constructor(
		runId: string,
		runDir: string,
		bus: EventBus,
		trust: TrustService,
	) {
		this.runId = runId;
		this.runDir = runDir;
		this.bus = bus;
		this.trust = trust;
	}

	async finalize(run: Run, summary: string): Promise<CloseoutResult> {
		await this.trust.drainPending();

		let nomination: CloseoutNomination = run.nominatedFindingId !== undefined
			? { nominatedFindingId: run.nominatedFindingId, nominatedRevision: run.nominatedRevision, autoNominated: false }
			: { autoNominated: false };

		if (nomination.nominatedFindingId === undefined) {
			const best = this.trust.bestVerifiedFinding(this.runId);
			if (best) {
				nomination = {
					nominatedFindingId: best.finding.id,
					nominatedRevision: best.revision,
					autoNominated: true,
				};
				const sub = best.finding.submissions.find((s) => s.revision === best.revision) ?? best.finding.submissions.at(-1);
				this.bus.emit(this.runId, "run.nominated", {
					findingId: nomination.nominatedFindingId,
					revision: nomination.nominatedRevision,
					auto: true,
					artifactSha256: sub?.artifactSha256,
				});
			} else {
				// Verified Partial Fallback (only when executable verifier recorded score > 0 on a frozen snapshot)
				const partial = this.trust.bestPartialScoredFinding?.(this.runId);
				if (partial) {
					nomination = {
						nominatedFindingId: partial.finding.id,
						nominatedRevision: partial.revision,
						autoNominated: true,
						partialFallback: true,
					};
					const sub = partial.finding.submissions.find((s) => s.revision === partial.revision) ?? partial.finding.submissions.at(-1);
					this.bus.emit(this.runId, "run.nominated", {
						findingId: nomination.nominatedFindingId,
						revision: nomination.nominatedRevision,
						auto: true,
						partialFallback: true,
						artifactSha256: sub?.artifactSha256,
					});
				}
			}
		}

		const findings = this.bus.store.list("findings", { runId: this.runId });
		const agents = this.bus.store.list("agents", { runId: this.runId });
		const nominated = nomination.nominatedFindingId !== undefined
			? findings.find((f) => f.id === nomination.nominatedFindingId)
			: undefined;
		const nomSub = nominated && nomination.nominatedFindingId !== undefined
			? nominated.submissions.find((s) => s.revision === nomination.nominatedRevision) ?? nominated.submissions.at(-1)
			: undefined;

		const markdown = [
			`# one_piece v2 Run Report (${this.runId})`,
			``,
			`- **Topology:** \`${run.topology}\``,
			`- **Goal:** ${run.goal.title}`,
			`- **Status:** ${run.status}`,
			`- **Agents:** ${agents.length} (${[...new Set(agents.map((a) => a.driverId))].join(", ") || "none"})`,
			`- **Nominated Deliverable:** ${
				nominated && nomination.nominatedFindingId !== undefined
					? `\`${nominated.id}\` rev ${nomination.nominatedRevision} (${nomination.partialFallback ? "auto-nominated partial fallback" : nomination.autoNominated ? "auto-nominated" : "explicit"}, sha256=${nomSub?.artifactSha256?.slice(0, 12) ?? "none"})`
					: "(none verified)"
			}`,
			``,
			`## Summary`,
			summary || "(no summary)",
			``,
			`## Verified Findings (${findings.filter((f) => f.status === "accepted").length}/${findings.length} accepted)`,
			...findings.map((f) => {
				const sub = f.submissions.at(-1);
				return `- **${f.id}** [${f.status}] (${f.level}, rev ${sub?.revision ?? 0}, sha=${sub?.artifactSha256?.slice(0, 12) ?? "n/a"}): ${f.claim}`;
			}),
			``,
		].join("\n");

		const reportPath = join(this.runDir, "report.md");
		writeFileSync(reportPath, markdown, "utf8");

		const reportNomination = nomination.nominatedFindingId !== undefined
			? { nominatedFindingId: nomination.nominatedFindingId, nominatedRevision: nomination.nominatedRevision }
			: {};
		const report: Report = {
			id: newId("rpt"),
			runId: this.runId,
			kind: "final",
			title: run.goal.title,
			markdown,
			...reportNomination,
			createdAt: Date.now(),
		};
		this.bus.save("reports", report);
		return { ...nomination, reportPath, report };
	}
}
