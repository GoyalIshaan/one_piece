import {
	assertNever,
	BOARD_POST_KINDS,
	type BoardPostKind,
	type EvolutionOperator,
	type IncomingAgentEnvelope,
	newId,
	type SwarmOsApi,
	type ToolDefinition,
	type WorkerHandle,
} from "@one-piece/core";
import type { EvolutionArchiveService } from "../evolution-archive.ts";
import type { ActiveEvolutionJob } from "./evolution.ts";

export interface FamilyWorktreeEntry {
	readonly agentId: string;
	readonly handle: string;
	readonly familyId: string;
	readonly operator: EvolutionOperator;
	readonly workspace: string;
	readonly branch?: string;
	status: "running" | "done" | "failed" | "interrupted";
}

export interface EvolutionDirectorToolsContext {
	readonly os: SwarmOsApi;
	readonly signal: AbortSignal;
	readonly goal: string;
	readonly rubric?: string;
	readonly archive: EvolutionArchiveService;
	readonly activeJobs: Map<string, ActiveEvolutionJob>;
	readonly directorHandles: Map<string, WorkerHandle>;
	readonly familyWorktrees: Map<string, FamilyWorktreeEntry>;
	readonly activeSteeringNotes: string[];
	readonly isRootEvolution: boolean;
	readonly ownSubtreeId: string;
	readonly ownDepth: number;
	readonly ownDefaultChannel: string;
	readonly enableBoard: boolean;
	readonly includeNegativeMemory: boolean;
	getStopRequestedByCheckpoint(): boolean;
	markDirectorUsedEvoTools(): void;
	markDirectorLaunchedAnyFamily(): void;
	ensureCandidateCheckout(branch: string, labelHint?: string): string | undefined;
	oneLineDiffStat(workspace: string): string;
	familyDisplayName(familyId: string): string;
	syncControlPlane(): Promise<"running" | "coalescing" | "aborted">;
	runReactiveRooflineAndCheckpoint(recentEvidence?: string): Promise<string>;
	spawnLeafWorkerJob(params: {
		directorAgentId: string;
		familyId: string;
		operator: EvolutionOperator;
		handle: string;
		baseRef: string;
		prompt: string;
		parentFindingIds?: readonly string[];
		avoidDrivers?: readonly string[];
		crossoverMeta?: { crossoverId: string; parentA: string; parentB: string; branchA: string; branchB: string; parentMaxScore: number; refPath?: string };
	}): ActiveEvolutionJob;
}

/**
 * Build the Evolution v4 Director tool suite (`evo_archive_status`, `evo_launch_family`,
 * `evo_spawn_mutation`, `evo_spawn_crossover`, `evo_stop_family`, `evo_transfer_insight`,
 * `evo_inspect_diff`, `evo_checkout_candidate`, `evo_nominate`, `evo_await`).
 */
export function buildEvolutionDirectorTools(
	evo: EvolutionDirectorToolsContext,
	directorAgentId: string,
): ToolDefinition[] {
	const {
		os,
		signal,
		goal,
		rubric,
		archive,
		activeJobs,
		directorHandles,
		familyWorktrees,
		activeSteeringNotes,
		isRootEvolution,
		ownSubtreeId,
		ownDepth,
		ownDefaultChannel,
		enableBoard,
		includeNegativeMemory,
		getStopRequestedByCheckpoint,
		markDirectorUsedEvoTools,
		markDirectorLaunchedAnyFamily,
		ensureCandidateCheckout,
		oneLineDiffStat,
		familyDisplayName,
		syncControlPlane,
		runReactiveRooflineAndCheckpoint,
		spawnLeafWorkerJob,
	} = evo;
	const buildDirectorTools = (subDirectorId: string): ToolDefinition[] => buildEvolutionDirectorTools(evo, subDirectorId);
	const baseTools = os.defaultToolsFor("planner", {
		board: "read-write",
		defaultChannel: ownDefaultChannel,
		defaultPostVisibility: isRootEvolution ? "global" : "subtree",
		subtreeId: ownSubtreeId,
		artifacts: true,
		findings: true,
		tasks: false,
		nominate: false,
		scheduler: "auto",
		canSpawn: false,
		spawnAgents: false,
		spawnTopology: true,
		evolutionDirector: true,
		sidekick: true,
	});

	const gaTools: ToolDefinition[] = [
		{
			name: "evo_archive_status",
			description: "Read the live compact Evolution v4 archive ledger (families, lazy worktree pointers with 1-line diffStat, distinct-niche elites, recommended crossover pairs, negative memory, and 2-Tier Roofline status).",
			inputSchema: {
				type: "object",
				properties: {
					family_id: { type: "string", description: "Optional family ID filter" },
				},
			},
			execute: async (args) => {
				await syncControlPlane();
				const fid = typeof args.family_id === "string" && args.family_id.trim() ? args.family_id.trim() : undefined;
				const running = [...activeJobs.values()]
					.filter((j) => !fid || j.familyId === fid)
					.map((j) => `${j.id}:${j.handle}[${j.operator}, fam=${j.familyId}]`);
				const worktreeLines = [...familyWorktrees.values()]
					.filter((w) => !fid || w.familyId === fid)
					.slice(-12)
					.map((w) => `- ${w.handle} [fam=${w.familyId}, ${w.status}, branch=${w.branch ?? "n/a"}, dir=${w.workspace}]: ${oneLineDiffStat(w.workspace)}`);
				const digest = archive.renderDirectorDigest(fid);
				const wtBlock = worktreeLines.length
					? `\nFamily Worktrees (lazy pointers — inspect only when candidates finish, tie, or stall):\n${worktreeLines.join("\n")}`
					: "";
				const steerLine = activeSteeringNotes.length
					? `\nHuman Steering Notes: ${activeSteeringNotes.slice(-3).join(" | ")}`
					: "";
				return {
					text: `${digest}${wtBlock}\nRunning slots (${running.length}): ${running.join(", ") || "none"}${steerLine}`,
					data: { runningCount: running.length, evaluations: archive.evaluations },
				};
			},
		},
		{
			name: "evo_checkout_candidate",
			description: "Lazily mount a directly executable detached git checkout for an archived elite finding or branch (mirroring .eval-exec and workspace links) so you can inspect diverging files or run targeted local/differential verification checks on demand.",
			inputSchema: {
				type: "object",
				properties: {
					branch_or_finding_id: { type: "string", description: "Elite finding ID or git branch name to check out" },
				},
				required: ["branch_or_finding_id"],
			},
			execute: (args) => {
				markDirectorUsedEvoTools();
				const raw = String(args.branch_or_finding_id ?? "").trim();
				if (!raw) return { text: "branch_or_finding_id is required.", isError: true };
				const elite = archive.getEliteByFinding(raw);
				const targetBranch = elite?.branch ?? raw;
				const checkoutDir = ensureCandidateCheckout(targetBranch, elite?.findingId ?? raw);
				if (!checkoutDir) {
					return { text: `Could not create detached checkout for ${raw} (branch=${targetBranch}).`, isError: true };
				}
				const stat = oneLineDiffStat(checkoutDir);
				return {
					text: `Checked out ${elite ? `${elite.findingId} (${targetBranch})` : targetBranch} -> ${checkoutDir} | ${stat}`,
					data: { checkoutDir, branch: targetBranch, findingId: elite?.findingId },
				};
			},
		},
		{
			name: "evo_inspect_diff",
			description: "Inspect the REAL git diff of an elite branch/finding (vs base or directly vs another elite) or read a specific file at that ref before designing crossover or mutations.",
			inputSchema: {
				type: "object",
				properties: {
					branch_or_finding_id: { type: "string", description: "Elite finding ID or git branch name" },
					compare_to_ref: { type: "string", description: "Optional second finding ID or git ref to diff against (defaults to run baseSha)" },
					file_path: { type: "string", description: "Optional relative file path to read verbatim at that ref" },
				},
				required: ["branch_or_finding_id"],
			},
			execute: (args) => {
				const resolveRef = (raw: string): string => {
					const clean = raw.trim();
					const byFinding = archive.getEliteByFinding(clean);
					if (byFinding) return byFinding.branch;
					return clean;
				};
				const targetRef = resolveRef(String(args.branch_or_finding_id ?? ""));
				if (!targetRef) return { text: "branch_or_finding_id is required.", isError: true };
				const filePath = typeof args.file_path === "string" && args.file_path.trim() ? args.file_path.trim() : undefined;
				if (filePath && os.worktrees.showFileAtRef) {
					try {
						const content = os.worktrees.showFileAtRef(targetRef, filePath, { maxChars: 16_000 });
						return { text: `File ${filePath} @ ${targetRef}:\n\n${content}` };
					} catch (err) {
						return { text: `Failed to read ${filePath} @ ${targetRef}: ${err instanceof Error ? err.message : String(err)}`, isError: true };
					}
				}
				const baseRef = typeof args.compare_to_ref === "string" && args.compare_to_ref.trim()
					? resolveRef(args.compare_to_ref)
					: os.worktrees.baseSha;
				const diff = os.worktrees.diffRefs
					? os.worktrees.diffRefs(baseRef, targetRef, { maxChars: 18_000 })
					: "(diffRefs unavailable)";
				return { text: `git diff ${baseRef}..${targetRef}:\n\n${diff}` };
			},
		},
		{
			name: "evo_launch_family",
			description: "Register a new orthogonal genetic family (#team-<familyId>) and asynchronously launch a leaf seed worker. For deeper recursive sub-directors or nested topologies, call `spawn_topology` + `await_agents`.",
			inputSchema: {
				type: "object",
				properties: {
					name: { type: "string", description: "Short descriptive family name" },
					hypothesis: { type: "string", description: "Distinct structural/algorithmic hypothesis this family explores" },
					niche_tag: { type: "string", description: "Behavioral niche tag (e.g. 'memory-layout', 'tree-broadcast', 'loop-unroll')" },
					seed_prompt: { type: "string", description: "Concrete opening prompt for this family's seed worker" },
					base_ref: { type: "string", description: "Optional git branch or finding ID to seed from (defaults to baseSha)" },
				},
				required: ["name", "hypothesis", "niche_tag", "seed_prompt"],
			},
			execute: async (args, ctx) => {
				markDirectorUsedEvoTools();
				if (signal.aborted || os.isInCloseoutReserve() || getStopRequestedByCheckpoint()) {
					return { text: "Cannot launch new family: run is closing or coalescing.", isError: true };
				}
				const gate = await syncControlPlane();
				if (gate !== "running") return { text: `Cannot launch family while run is ${gate}.`, isError: true };

				const famName = String(args.name ?? "").trim();
				const hypothesis = String(args.hypothesis ?? "").trim();
				const nicheTag = String(args.niche_tag ?? "general").trim();
				const seedPrompt = String(args.seed_prompt ?? "").trim();
				if (!famName || !hypothesis || !seedPrompt) {
					return { text: "name, hypothesis, and seed_prompt are required.", isError: true };
				}
				const rawBase = typeof args.base_ref === "string" && args.base_ref.trim() ? args.base_ref.trim() : undefined;
				const resolvedBase = rawBase ? (archive.getEliteByFinding(rawBase)?.branch ?? rawBase) : os.worktrees.baseSha;

				const fam = archive.launchFamily({
					directorAgentId: ctx.agentId,
					name: famName,
					hypothesis,
					nicheTag,
					depth: ownDepth + 1,
				});
				markDirectorLaunchedAnyFamily();
				os.bus.emit(
					os.runId,
					"evolution.family_launched",
					{
						familyId: fam.id,
						directorAgentId: ctx.agentId,
						name: fam.name,
						channel: fam.channel,
						hypothesis: fam.hypothesis,
						nicheTag: fam.nicheTag,
						depth: fam.depth,
					},
					ctx.agentId,
				);
				if (enableBoard) {
					const famSubtree = ownSubtreeId === "root" ? fam.id : `${ownSubtreeId}/${fam.id}`;
					try {
						os.board.publish({
							runId: os.runId,
							authorAgentId: ctx.agentId,
							channel: fam.channel,
							subtreeId: famSubtree,
							topic: "family-charter",
							kind: "hypothesis",
							summary: `Family charter: ${fam.name} (${fam.nicheTag})`,
							body: `Hypothesis: ${fam.hypothesis}\nNiche: ${fam.nicheTag}\nBase ref: ${resolvedBase.slice(0, 12)}`,
							labels: {
								"os:auto": "true",
								"os:family": fam.id,
								"os:niche": fam.nicheTag,
							},
							isOsActor: true,
						});
					} catch {
						// Non-fatal board projection.
					}
				}

				const rooflineBlock = archive.roofline
					? `Roofline (${archive.roofline.metricName}): Tier-1 Hard=${archive.roofline.hardCeiling ?? "unbounded"} | Tier-2 Paradigm=${archive.roofline.paradigmCeiling ?? "open"} | Bottleneck: ${archive.roofline.activeBottleneck}`
					: "";
				const shiftBlock = archive.paradigmShift
					? `ACTIVE PARADIGM-SHIFT DIRECTIVE: ${archive.paradigmShift.directive}`
					: "";
				const negBlock = includeNegativeMemory && archive.getNegativeMemory().length
					? `Avoid repeating known dead-ends:\n${archive.getNegativeMemory().slice(-5).map((n) => `- ${n.hypothesis} -> ${n.failureReason}`).join("\n")}`
					: "";

				const workerJob = spawnLeafWorkerJob({
					directorAgentId: ctx.agentId,
					familyId: fam.id,
					operator: "seed",
					handle: `seed-${fam.nicheTag.slice(0, 14)}-${fam.id.slice(-4)}`,
					baseRef: resolvedBase,
					prompt: [
						`Family ${fam.id} ("${fam.name}", niche=${fam.nicheTag}, channel=#${fam.channel}) [SEED]`,
						`Goal: ${goal}`,
						rubric ? `Rubric: ${rubric}` : "",
						`Family Hypothesis: ${fam.hypothesis}`,
						rooflineBlock,
						shiftBlock,
						negBlock,
						seedPrompt,
						`Verify rigorously, call report_finding with a numeric score, post key findings/dead-ends to #${fam.channel} via board_post(kind=...), and if you need private guidance from your director send dm_send(to="@${os.store.get("agents", ctx.agentId)?.handle ?? ctx.agentId}", text="...").`,
					].filter(Boolean).join("\n\n"),
				});
				return {
					text: `Launched family ${fam.id} ("${fam.name}", #${fam.channel}) with async seed worker job=${workerJob.id}. Call evo_await(mode='any') when ready to collect completions.`,
					data: { familyId: fam.id, jobId: workerJob.id, channel: fam.channel },
				};
			},
		},
		{
			name: "evo_spawn_mutation",
			description: "Asynchronously spawn a leaf mutator worker branched directly from a verified parent elite's git branch.",
			inputSchema: {
				type: "object",
				properties: {
					family_id: { type: "string", description: "Target active family ID" },
					parent_finding_id: { type: "string", description: "Verified elite finding ID to branch from" },
					mutation_directive: { type: "string", description: "Specific mutation or ablation instruction" },
				},
				required: ["family_id", "parent_finding_id", "mutation_directive"],
			},
			execute: async (args, ctx) => {
				markDirectorUsedEvoTools();
				if (signal.aborted || os.isInCloseoutReserve() || getStopRequestedByCheckpoint()) {
					return { text: "Cannot spawn mutation: run is closing or coalescing.", isError: true };
				}
				const gate = await syncControlPlane();
				if (gate !== "running") return { text: `Cannot spawn mutation while run is ${gate}.`, isError: true };

				const famId = String(args.family_id ?? "").trim();
				const parentId = String(args.parent_finding_id ?? "").trim();
				const directive = String(args.mutation_directive ?? "").trim();
				const fam = archive.getFamily(famId);
				if (!fam || fam.status !== "active") {
					return { text: `Active family not found: ${famId}`, isError: true };
				}
				const parent = archive.getEliteByFinding(parentId);
				if (!parent) {
					return { text: `Parent elite finding not found in archive: ${parentId}`, isError: true };
				}
				const negBlock = includeNegativeMemory && archive.getNegativeMemory().length
					? `Negative memory (do not repeat):\n${archive.getNegativeMemory().slice(-5).map((n) => `- ${n.hypothesis} -> ${n.failureReason}`).join("\n")}`
					: "";
				const shiftBlock = archive.paradigmShift
					? `ACTIVE PARADIGM-SHIFT DIRECTIVE: ${archive.paradigmShift.directive}`
					: "";
				const job = spawnLeafWorkerJob({
					directorAgentId: ctx.agentId,
					familyId: fam.id,
					operator: "mutate",
					handle: `mut-${fam.nicheTag.slice(0, 12)}-${newId("m").slice(-4)}`,
					baseRef: parent.branch,
					parentFindingIds: [parent.findingId],
					prompt: [
						`Family ${fam.id} ("${fam.name}") [MUTATE from ${parent.findingId}, score=${parent.score.toFixed(4)}]`,
						`Goal: ${goal}`,
						rubric ? `Rubric: ${rubric}` : "",
						shiftBlock,
						`Parent Summary: ${parent.summary}`,
						`Mutation Directive: ${directive}`,
						negBlock,
						`Verify strictly, beat the parent score, and call \`report_finding\` with a numeric \`score\`. Post insights/dead-ends to #${fam.channel} via \`board_post(kind=...)\`, endorse helpful peer posts via \`board_react\`, or DM @${os.store.get("agents", ctx.agentId)?.handle ?? ctx.agentId} privately via \`dm_send\`.`,
					].filter(Boolean).join("\n\n"),
				});
				return {
					text: `Spawned async mutation job=${job.id} (${job.handle}) in family ${fam.id} off ${parent.branch}.`,
					data: { jobId: job.id, familyId: fam.id, baseBranch: parent.branch },
				};
			},
		},
		{
			name: "evo_spawn_crossover",
			description: "Asynchronously spawn a dedicated Code-Level Crossover/Merge Subtree starting on Parent A's git branch while providing Parent B's FULL real git diff AND a read-only reference checkout of Parent B.",
			inputSchema: {
				type: "object",
				properties: {
					parent_a_finding_id: { type: "string", description: "Primary elite finding ID (worktree starts on its branch)" },
					parent_b_finding_id: { type: "string", description: "Partner elite finding ID (full git diff + read-only checkout attached)" },
					synthesis_hypothesis: { type: "string", description: "Why combining A and B should beat max(score(A), score(B))" },
					target_family_id: { type: "string", description: "Optional target active family ID (defaults to Parent A's family)" },
				},
				required: ["parent_a_finding_id", "parent_b_finding_id", "synthesis_hypothesis"],
			},
			execute: async (args, ctx) => {
				markDirectorUsedEvoTools();
				if (signal.aborted || os.isInCloseoutReserve() || getStopRequestedByCheckpoint()) {
					return { text: "Cannot spawn crossover: run is closing or coalescing.", isError: true };
				}
				const gate = await syncControlPlane();
				if (gate !== "running") return { text: `Cannot spawn crossover while run is ${gate}.`, isError: true };

				const idA = String(args.parent_a_finding_id ?? "").trim();
				const idB = String(args.parent_b_finding_id ?? "").trim();
				const hypothesis = String(args.synthesis_hypothesis ?? "").trim();
				const eliteA = archive.getEliteByFinding(idA);
				const eliteB = archive.getEliteByFinding(idB);
				if (!eliteA || !eliteB) {
					return { text: `Both parent_a (${idA}) and parent_b (${idB}) must exist in archive.`, isError: true };
				}
				if (eliteA.findingId === eliteB.findingId) {
					return { text: "Crossover requires two distinct elite findings.", isError: true };
				}
				const famId = typeof args.target_family_id === "string" && args.target_family_id.trim()
					? args.target_family_id.trim()
					: eliteA.familyId;
				const crossoverId = newId("xov");
				const parentDiffB = os.worktrees.diffRefs
					? os.worktrees.diffRefs(os.worktrees.baseSha, eliteB.branch, { maxChars: 14_000 })
					: eliteB.diffStat;
				let refPath: string | undefined;
				try {
					refPath = os.worktrees.createReadOnlyReference?.(eliteB.branch, `xov-${crossoverId}`);
				} catch {
					refPath = undefined;
				}
				const parentMaxScore = archive.roofline?.higherIsBetter === false
					? Math.min(eliteA.score, eliteB.score)
					: Math.max(eliteA.score, eliteB.score);

				os.bus.emit(
					os.runId,
					"evolution.crossover_started",
					{
						crossoverId,
						parentA: eliteA.findingId,
						parentB: eliteB.findingId,
						branchA: eliteA.branch,
						branchB: eliteB.branch,
						mode: "subtree",
					},
					ctx.agentId,
				);

				const job = spawnLeafWorkerJob({
					directorAgentId: ctx.agentId,
					familyId: famId,
					operator: "crossover",
					handle: `xov-${crossoverId.slice(-5)}`,
					baseRef: eliteA.branch,
					parentFindingIds: [eliteA.findingId, eliteB.findingId],
					crossoverMeta: {
						crossoverId,
						parentA: eliteA.findingId,
						parentB: eliteB.findingId,
						branchA: eliteA.branch,
						branchB: eliteB.branch,
						parentMaxScore,
						refPath,
					},
					prompt: [
						`CODE-LEVEL CROSSOVER ${crossoverId}: Parent A=${eliteA.findingId} (score=${eliteA.score.toFixed(4)}) × Parent B=${eliteB.findingId} (score=${eliteB.score.toFixed(4)})`,
						`Goal: ${goal}`,
						rubric ? `Rubric: ${rubric}` : "",
						`Synthesis Hypothesis: ${hypothesis}`,
						`Your writable worktree starts on Parent A (${eliteA.branch}).`,
						refPath ? `Read-only full source checkout of Parent B (${eliteB.branch}) is mounted at: ${refPath}` : "",
						`## Parent B Actual Git Diff (${os.worktrees.baseSha.slice(0, 8)}..${eliteB.branch})\n\`\`\`diff\n${parentDiffB}\n\`\`\``,
						`Target Acceptance Bar: Combine the complementary mechanisms of A and B cleanly so the verified score beats ${parentMaxScore.toFixed(4)} (or passes the union of checks), then call \`report_finding\` with a numeric \`score\`. Post integration lessons/dead-ends to #${archive.getFamily(famId)?.channel ?? `team-${famId}`} via \`board_post(kind=...)\` or DM your director via \`dm_send\`.`,
					].filter(Boolean).join("\n\n"),
				});
				return {
					text: `Spawned code-level crossover job=${job.id} (${crossoverId}) combining ${eliteA.findingId} × ${eliteB.findingId}${refPath ? ` (Partner B ref mounted at ${refPath})` : ""}.`,
					data: { jobId: job.id, crossoverId, parentA: eliteA.findingId, parentB: eliteB.findingId },
				};
			},
		},
		{
			name: "evo_stop_family",
			description: "Cancel running agents in a stagnating family, mark it pruned, record negative memory, and optionally crosspost lessons to #swarm.",
			inputSchema: {
				type: "object",
				properties: {
					family_id: { type: "string" },
					reason: { type: "string" },
					transfer_summary: { type: "string", description: "Optional concise lessons to share with remaining families on #swarm" },
				},
				required: ["family_id", "reason"],
			},
			execute: (args, ctx) => {
				const famId = String(args.family_id ?? "").trim();
				const reason = String(args.reason ?? "").trim() || "Pruned by Evolution Director";
				let cancelledCount = 0;
				for (const job of activeJobs.values()) {
					if (job.familyId === famId) {
						job.cancel();
						cancelledCount += 1;
					}
				}
				const pruned = archive.pruneFamily(famId, reason);
				if (!pruned.ok) {
					return { text: `Could not prune family ${famId} (missing or already terminal).`, isError: true };
				}
				os.bus.emit(
					os.runId,
					"evolution.family_pruned",
					{ familyId: famId, reason, bestScore: pruned.bestScore },
					ctx.agentId,
				);
				const famName = familyDisplayName(famId);
				const famChannel = pruned.family?.channel ?? `team-${famId}`;
				const famSubtree = ownSubtreeId === "root" ? famId : `${ownSubtreeId}/${famId}`;
				const transfer = typeof args.transfer_summary === "string" && args.transfer_summary.trim() ? args.transfer_summary.trim() : undefined;
				if (enableBoard) {
					let teamPostId: string | undefined;
					try {
						const teamPost = os.board.publish({
							runId: os.runId,
							authorAgentId: ctx.agentId,
							channel: famChannel,
							subtreeId: famSubtree,
							topic: "family-pruned",
							kind: "dead_end",
							summary: `Pruned ${famName}`,
							body: [
								`Reason: ${reason}`,
								pruned.bestScore !== undefined ? `Best score reached: ${pruned.bestScore.toFixed(4)}` : "",
								transfer ? `Lessons for other families:\n${transfer}` : "",
							].filter(Boolean).join("\n\n"),
							labels: { "os:family": famId },
							isOsActor: true,
						});
						teamPostId = teamPost.id;
					} catch {
						// Non-fatal.
					}
					if (transfer) {
						os.board.publish({
							runId: os.runId,
							authorAgentId: ctx.agentId,
							channel: "swarm",
							topic: "family-lessons",
							kind: "dead_end",
							quotedPostId: teamPostId,
							summary: `Lessons from pruned ${famName}`,
							body: `Reason: ${reason}\n\n${transfer}`,
							labels: { "os:from_family": famId },
							isOsActor: true,
						});
					}
				}
				return {
					text: `Pruned family ${famName} (${famId}; cancelled ${cancelledCount} active job(s)).`,
					data: { familyId: famId, familyName: famName, cancelledCount },
				};
			},
		},
		{
			name: "evo_transfer_insight",
			description: "Transfer a verified discovery or dead-end across families via 1 canonical Swarm Reddit board post (#swarm or target #team-<slug>) plus live OS steer fanout to active workers (zero duplicate DM posts).",
			inputSchema: {
				type: "object",
				properties: {
					from_family_id: { type: "string" },
					to_family_id_or_all: { type: "string", description: "'all' (posts once to #swarm + steers active workers) or a specific target family ID" },
					summary: { type: "string" },
					kind: { type: "string", enum: [...BOARD_POST_KINDS], description: "Optional flair (default 'discovery')" },
					quote_post_id: { type: "string", description: "Optional source board post ID to quote/crosspost" },
				},
				required: ["from_family_id", "to_family_id_or_all", "summary"],
			},
			execute: async (args, ctx) => {
				const fromFam = String(args.from_family_id ?? "").trim();
				const target = String(args.to_family_id_or_all ?? "all").trim();
				const summary = String(args.summary ?? "").trim();
				const rawKind = typeof args.kind === "string" ? args.kind.trim() : undefined;
				const kind: BoardPostKind = rawKind && (BOARD_POST_KINDS as readonly string[]).includes(rawKind)
					? (rawKind as BoardPostKind)
					: "discovery";
				const quotePostId = typeof args.quote_post_id === "string" && args.quote_post_id.trim() ? args.quote_post_id.trim() : undefined;
				if (!summary) return { text: "summary is required.", isError: true };

				const fromName = familyDisplayName(fromFam);
				const targetFam = target !== "all" ? archive.getFamily(target) : undefined;
				const targetName = target === "all" ? "all families" : familyDisplayName(target);
				const channel = targetFam ? targetFam.channel : "swarm";
				const targetSubtreeId = targetFam
					? (ownSubtreeId === "root" ? targetFam.id : `${ownSubtreeId}/${targetFam.id}`)
					: undefined;
				const post = os.board.publish({
					runId: os.runId,
					authorAgentId: ctx.agentId,
					channel,
					subtreeId: targetSubtreeId,
					topic: "cross-family-insight",
					kind,
					quotedPostId: quotePostId,
					summary: `Insight: ${fromName} → ${targetName}`,
					body: summary,
					labels: {
						"os:from_family": fromFam,
						"os:to_family": target,
					},
					isOsActor: true,
				});
				let steered = 0;
				for (const job of activeJobs.values()) {
					if (target === "all" ? job.familyId !== fromFam : job.familyId === target) {
						await job
							.steer(`[Insight from ${fromName}] ${summary}`, {
								sourcePostId: post.id,
								steerType: "insight_fanout",
							})
							.catch(() => {});
						steered += 1;
					}
				}
				return {
					text: `Transferred insight via ${post.id} in #${channel} (${fromName} → ${targetName}) and steered ${steered} active worker(s).`,
					data: { postId: post.id, channel, steered },
				};
			},
		},
		{
			name: "evo_await",
			description: "Wait asynchronously for running evolution workers (defaults to mode='any' so there are ZERO wave barrier stalls). Immediately wakes if any worker sends you a DM or @mention so you can answer questions mid-flight. Runs reactive Roofline checks & returns updated archive digest.",
			inputSchema: {
				type: "object",
				properties: {
					job_ids: { type: "array", items: { type: "string" }, description: "Optional specific job IDs to await" },
					mode: { type: "string", enum: ["any", "all"], description: "Default 'any' (reactive zero-barrier scheduling)" },
					timeout_seconds: { type: "number", minimum: 1, maximum: 600 },
				},
			},
			execute: async (args, ctx) => {
				markDirectorUsedEvoTools();
				const gate = await syncControlPlane();
				if (gate === "coalescing") {
					return { text: "Run is coalescing — finish up so best verified elite is nominated." };
				}
				const requested = Array.isArray(args.job_ids)
					? args.job_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
					: [];
				const targets = requested.length
					? requested.map((id) => activeJobs.get(id)).filter((j): j is ActiveEvolutionJob => Boolean(j))
					: [...activeJobs.values()].filter((j) => j.parentDirectorId === ctx.agentId);
				if (!targets.length) {
					return { text: "No active evolution jobs to await (if you launched a sub-topology via spawn_topology, use await_agents).\n\n" + archive.renderDirectorDigest() };
				}

				const mode = args.mode === "all" ? "all" : "any";
				const timeoutMs = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds)
					? Math.max(1_000, Math.floor(args.timeout_seconds * 1_000))
					: undefined;

				type EvoAwaitOutcome =
					| { readonly kind: "settled"; readonly results: Array<Awaited<ActiveEvolutionJob["promise"]>> }
					| { readonly kind: "messages"; readonly envelopes: IncomingAgentEnvelope[] }
					| { readonly kind: "timed_out" };

				const raceAbort = new AbortController();
				const onCtxAbort = () => raceAbort.abort(ctx.signal.reason);
				ctx.signal.addEventListener("abort", onCtxAbort, { once: true });
				let timer: ReturnType<typeof setTimeout> | undefined;

				const runAwait = async (): Promise<EvoAwaitOutcome> => {
					try {
						const jobPromise: Promise<EvoAwaitOutcome> = (
							mode === "all"
								? Promise.all(targets.map((t) => t.promise))
								: Promise.race(targets.map((t) => t.promise)).then((r) => [r])
						).then((results) => ({ kind: "settled", results }));

						const racers: Array<Promise<EvoAwaitOutcome>> = [jobPromise];
						if (os.waitForIncomingMessage) {
							const msgPromise: Promise<EvoAwaitOutcome> = os
								.waitForIncomingMessage(ctx.agentId, raceAbort.signal)
								.then((envelopes) =>
									envelopes.length
										? ({ kind: "messages", envelopes } as const)
										: new Promise<EvoAwaitOutcome>(() => {}),
								);
							racers.push(msgPromise);
						}
						if (timeoutMs) {
							racers.push(
								new Promise<EvoAwaitOutcome>((resolve) => {
									timer = setTimeout(() => resolve({ kind: "timed_out" }), timeoutMs);
									timer.unref?.();
								}),
							);
						}
						return await Promise.race(racers);
					} finally {
						if (timer) clearTimeout(timer);
						raceAbort.abort();
						ctx.signal.removeEventListener("abort", onCtxAbort);
					}
				};

				// Park director's permit AND active turn clock while awaiting children so 1-slot pools never deadlock
				// and wait time is tracked separately from actual Director execution time!
				const outcome = os.withParkedWait
					? await os.withParkedWait(ctx.agentId, runAwait)
					: await (async () => {
						const dirHandle = directorHandles.get(ctx.agentId) ?? directorHandles.get(directorAgentId);
						dirHandle?.selection.park?.();
						try {
							return await runAwait();
						} finally {
							dirHandle?.selection.unpark?.();
						}
					})();

				if (outcome.kind === "timed_out") {
					return { text: `evo_await timed out after ${args.timeout_seconds}s while ${targets.length} job(s) remain running.` };
				}

				if (outcome.kind === "messages") {
					const hasDm = outcome.envelopes.some((e) => e.kind === "dm");
					const hasMention = outcome.envelopes.some((e) => e.kind === "mention");
					const msgLines = outcome.envelopes.map((env) => {
						switch (env.kind) {
							case "dm": {
								const who = env.dm.fromHandle ?? env.dm.fromAgentId;
								return `- [${env.dm.id}] Private DM from @${who} (${env.dm.fromAgentId}): ${env.dm.body.slice(0, 600)}`;
							}
							case "mention": {
								const who = env.post.authorHandle ?? env.post.authorAgentId;
								const chan = env.post.channel ?? "swarm";
								return `- [${env.post.id}] @mention in #${chan} from @${who} (${env.post.authorAgentId}): ${env.post.body.slice(0, 600)}`;
							}
							case "steer": {
								const who = env.fromHandle ?? env.fromAgentId;
								return `- [${env.steerId}] Steer (${env.steerType}) from @${who}: ${env.body.slice(0, 600)}`;
							}
							default:
								return assertNever(env, "Unhandled IncomingAgentEnvelope");
						}
					});
					const hints: string[] = [];
					if (hasDm) hints.push('Reply privately via dm_send(reply_to="<dmId>", text="...")');
					if (hasMention) hints.push('Reply on board via board_post(reply_to="<postId>", text="...")');
					hints.push("and resume awaiting with evo_await(mode='any').");
					return {
						text: [
							`Woke early from evo_await due to ${outcome.envelopes.length} incoming update(s) (${targets.length} job(s) still running):`,
							...msgLines,
							hints.join(" "),
						].join("\n"),
						data: {
							wokeByMessages: true,
							messages: outcome.envelopes.map((env) =>
								env.kind === "dm"
									? { kind: "dm", id: env.dm.id, from: env.dm.fromAgentId, body: env.dm.body }
									: env.kind === "mention"
										? { kind: "mention", id: env.post.id, from: env.post.authorAgentId, body: env.post.body }
										: { kind: "steer", id: env.steerId, from: env.fromAgentId, body: env.body },
							),
							remainingCount: targets.length,
						},
					};
				}

				const settled = outcome.results;
				for (const s of settled) {
					activeJobs.delete(s.id);
				}

				// Run reactive Roofline refinement & checkpoint check on wakeup (at root level)
				const evidence = settled.map((s) => `${s.handle}[${s.operator}]: score=${s.score ?? "n/a"} ${s.summary}`).join("\n");
				const ckptNotes = isRootEvolution ? await runReactiveRooflineAndCheckpoint(evidence) : "";
				const resultLines = settled.map(
					(s) =>
						`- ${s.id} (${s.handle}, fam=${s.familyId}, op=${s.operator}, status=${s.status}${s.findingId ? `, finding=${s.findingId}` : ""}${s.score !== undefined ? `, score=${s.score.toFixed(4)}` : ""}${s.accepted ? " [ACCEPTED]" : ""}): ${s.summary.slice(0, 220)}`,
				);
				const remainingCount = [...activeJobs.values()].filter((j) => j.parentDirectorId === ctx.agentId).length;
				const tiedCount = archive.tiedTopElites().length;
				const distinctCount = archive.distinctTopElites(4).length;
				const synthesisCue = tiedCount >= 2
					? `Action hint: ${tiedCount} distinct-tree elites are TIED at the same online score — do NOT assume the online check verified full spec compliance. Pull pairwise diffs via \`evo_inspect_diff(a, compare_to_ref=b)\` and mount checkouts via \`evo_checkout_candidate\` to run targeted differential checks, merge complementary fixes with \`evo_spawn_crossover\`, or crown the verified strongest with \`evo_nominate\`.`
					: distinctCount >= 2
						? `Action hint: ${distinctCount} distinct candidates exist in the archive — inspect diverging diffs via \`evo_inspect_diff\` / \`evo_checkout_candidate\` and consider \`evo_spawn_crossover\` or targeted \`evo_spawn_mutation\`.`
						: "";
				return {
					text: [
						`Collected ${settled.length} evolution job(s) (${remainingCount} still running):`,
						...resultLines,
						...(ckptNotes ? ["", ckptNotes] : []),
						...(synthesisCue ? ["", synthesisCue] : []),
						"",
						archive.renderDirectorDigest(),
					].join("\n"),
					data: { results: settled, remainingCount, shouldStop: getStopRequestedByCheckpoint() },
				};
			},
		},
		{
			name: "evo_nominate",
			description: "Explicitly crown a verified archive elite as the preferred final deliverable after verifying diverging behavior via evo_inspect_diff / evo_checkout_candidate.",
			inputSchema: {
				type: "object",
				properties: {
					finding_id: { type: "string", description: "Accepted archive elite finding ID to prefer for final nomination" },
					rationale: { type: "string", description: "Concrete technical reason this candidate is strongest (edge cases, tests, spec compliance)" },
				},
				required: ["finding_id", "rationale"],
			},
			execute: (args: Record<string, unknown>) => {
				markDirectorUsedEvoTools();
				const fid = String(args.finding_id ?? "").trim();
				const rationale = String(args.rationale ?? "").trim();
				const candidate = archive.getEliteByFinding(fid);
				if (!candidate) {
					return { text: `Finding ${fid} not found in evolution archive.`, isError: true };
				}
				const curBest = archive.bestElite();
				if (curBest?.accepted && !candidate.accepted) {
					return {
						text: `Refused to nominate unaccepted finding ${fid} over accepted incumbent ${curBest.findingId}.`,
						isError: true,
					};
				}
				const elite = archive.preferElite(fid)!;
				os.bus.emit(os.runId, "phase.changed", {
					to: "evolution-director-nominated",
					reason: `Director nominated ${elite.findingId} (score=${elite.score.toFixed(4)}): ${rationale.slice(0, 200)}`,
				});
				return {
					text: `Marked elite ${elite.findingId} (score=${elite.score.toFixed(4)}, fam=${elite.familyId}) as Director-preferred winner: ${rationale.slice(0, 240)}`,
					data: { findingId: elite.findingId, score: elite.score },
				};
			},
		} satisfies ToolDefinition,
	];

	return [...baseTools, ...gaTools].sort((a, b) => a.name.localeCompare(b.name));
}
