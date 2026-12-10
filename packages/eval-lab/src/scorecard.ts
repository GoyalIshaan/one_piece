import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	toScorecardFaultState,
	type AgentRoleCategory,
	type AnytimeMetrics,
	type AnytimePoint,
	type CanonicalEvent,
	type EvalTask,
	type GradeReport,
	type HarnessRunReceipt,
	type HarnessRunSpec,
	type LossDecomposition,
	type MechanismTelemetry,
	type PreparedTask,
	type Scorecard,
	type SwarmDynamics,
	type TimeComputeBreakdown,
	type TokenBreakdown,
} from "./contracts.ts";
import { readRunEvents, type AgentDocSummary, type DmDocSummary, type PostDocSummary } from "./event-reader.ts";
import { detectHarnessFaults, gitReproducibility } from "./sandbox.ts";

const COORDINATION_TOOLS = new Set([
	"ask_peer",
	"message_peer",
	"read_environment",
	"share_context",
	"swarm_task",
	"post_board",
	"read_board",
	"read_board_post",
	"board_search",
	"board_publish",
	"board_post",
	"board_react",
	"board_edit",
	"board_visit",
	"board_wait",
	"swarm_users",
	"dm_send",
	"dm_inbox",
	"spawn_children",
	"spawn_agent",
	"spawn_agents",
	"spawn_topology",
	"await_agents",
	"steer_or_cancel_agent",
	"inspect_children",
	"evo_launch_family",
	"evo_spawn_mutation",
	"evo_spawn_crossover",
	"evo_stop_family",
	"evo_transfer_insight",
	"evo_inspect_diff",
	"evo_archive_status",
	"evo_await",
	"spawn_task",
	"wait_for_children",
	"yield_until",
	"list_children",
	"steer_child",
	"cut_child",
	"reallocate_budget",
	"ask",
	"respond_to_question",
	"search_board",
	"claim_task",
	"complete_task",
	"release_task",
	"run_swarm_script",
]);

const VERIFICATION_TOOLS = new Set([
	"report_finding",
	"nominate",
	"evo_nominate",
	"evo_checkout_candidate",
	"inspect_finding",
	"submit_verdict",
	"challenge_finding",
	"run_check",
	"verify_candidate",
	"recommend",
	"decide_epoch",
	"request_epoch_review",
]);

const WORK_TOOLS = new Set([
	"bash",
	"terminal",
	"read_file",
	"write_file",
	"edit_file",
	"grep_files",
	"load_skill",
	"call_tool",
	"apply_workspace_change",
	"list_files",
	"submit_job",
	"wait_job",
	"job_status",
	"read_artifact",
	"write_checkpoint",
	"finish",
	"code_read",
	"code_edit",
	"code_publish",
	"code_sign",
	"kernel_try",
	"kernel_read",
	"kernel_finish",
]);

const BOARD_WRITE_TOOLS = new Set(["board_post", "board_publish", "post_board", "board_edit", "board_react"]);
const BOARD_READ_TOOLS = new Set(["board_search", "read_board", "search_board", "board_visit", "read_board_post", "board_wait"]);
const BOARD_FEED_TOOLS = new Set(["board_feed"]);
const BOARD_POLL_TOOLS = new Set(["board_search", "read_board", "search_board", "board_wait", "board_feed"]);
const BOARD_ANY_TOOLS = new Set([...BOARD_WRITE_TOOLS, ...BOARD_READ_TOOLS, ...BOARD_FEED_TOOLS]);

export interface TranscriptApiUsageStep {
	inputTokens?: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	outputTokens?: number;
	reasoningTokens?: number;
	totalTokens?: number;
	compacted?: boolean;
}

export interface CliKvCompactionMetrics {
	freshInput: number;
	cumulativeContextTokens: number;
	inferredSilentCompactions: number;
	postCompactionCacheMissTokens: number;
}

/**
 * Parse per-API-request usage entries (`apiUsageSteps`) from `run/transcripts/*.jsonl`
 * so intra-turn silent compactions inside long CLI worker turns are detected without
 * leaving CLI subscription mode.
 */
export function readTranscriptApiUsageSteps(transcriptsDir: string): Map<string, TranscriptApiUsageStep[]> {
	const byAgent = new Map<string, TranscriptApiUsageStep[]>();
	if (!existsSync(transcriptsDir)) return byAgent;
	let files: string[];
	try {
		files = readdirSync(transcriptsDir).filter((f) => f.endsWith(".jsonl")).sort();
	} catch {
		return byAgent;
	}
	for (const file of files) {
		const agentId = file.slice(0, -".jsonl".length);
		const steps: TranscriptApiUsageStep[] = [];
		try {
			const raw = readFileSync(join(transcriptsDir, file), "utf8");
			for (const line of raw.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				const parsed = JSON.parse(trimmed) as { apiUsageSteps?: unknown };
				if (!Array.isArray(parsed.apiUsageSteps)) continue;
				for (const s of parsed.apiUsageSteps) {
					if (s && typeof s === "object") steps.push(s as TranscriptApiUsageStep);
				}
			}
		} catch {
			// Best-effort transcript parsing; never fail scorecard extraction.
		}
		if (steps.length > 0) byAgent.set(agentId, steps);
	}
	return byAgent;
}

/**
 * Compute CLI- and Pi-accurate uncached input (`freshInput`), cumulative KV attention footprint
 * (`cumulativeContextTokens`), black-box CLI silent compaction count (`inferredSilentCompactions`),
 * and post-compaction KV re-prefill cliffs (`postCompactionCacheMissTokens`).
 */
export function computeCliKvAndCompactionMetrics(
	events: readonly CanonicalEvent[],
	transcriptApiStepsByAgent?: ReadonlyMap<string, readonly TranscriptApiUsageStep[]>,
): CliKvCompactionMetrics {
	const hasModelCalls = events.some((e) => e.type === "model.call");
	let freshInput = 0;
	let cumulativeContextTokens = 0;
	let inferredSilentCompactions = 0;
	let postCompactionCacheMissTokens = 0;

	const prevByAgent = new Map<string, { effectiveInput: number; hitRate?: number }>();
	const pendingResetByAgent = new Set<string>();
	let sawTurnInput = false;

	for (const e of events) {
		const aid = e.agentId ?? "root";
		if (e.type === "agent.compacted" || e.type === "context.compacted" || e.type === "agent.handoff") {
			pendingResetByAgent.add(aid);
			continue;
		}
		if (hasModelCalls && e.type === "model.call") {
			sawTurnInput = true;
			const inTok = Number(e.data.input ?? 0);
			const crTok = Number(e.data.cacheReadTokens ?? 0);
			const cwTok = Number(e.data.cacheWriteTokens ?? 0);
			const effectiveInput = inTok + crTok + cwTok;
			const freshTok = Math.max(0, effectiveInput - crTok);
			freshInput += freshTok;
			cumulativeContextTokens += effectiveInput;
			if (pendingResetByAgent.has(aid)) {
				postCompactionCacheMissTokens += freshTok;
				pendingResetByAgent.delete(aid);
			}
			const hitRate = effectiveInput > 0 ? crTok / effectiveInput : undefined;
			prevByAgent.set(aid, { effectiveInput, hitRate });
			continue;
		}
		if (!hasModelCalls && e.type === "agent.turn") {
			const hasIn = typeof e.data.inputTokens === "number" && Number.isFinite(e.data.inputTokens);
			const hasCr = typeof e.data.cachedTokens === "number" && Number.isFinite(e.data.cachedTokens);
			if (!hasIn && !hasCr) continue;
			sawTurnInput = true;
			const inTok = hasIn ? Number(e.data.inputTokens) : 0;
			const crTok = hasCr ? Number(e.data.cachedTokens) : 0;
			const effectiveInput = Math.max(inTok, crTok);
			const freshTok = Math.max(0, effectiveInput - crTok);
			const hitRate =
				typeof e.data.cacheHitRate === "number" && Number.isFinite(e.data.cacheHitRate)
					? e.data.cacheHitRate
					: hasCr && effectiveInput > 0
						? Math.min(1, crTok / effectiveInput)
						: undefined;

			freshInput += freshTok;
			cumulativeContextTokens += effectiveInput;

			const prev = prevByAgent.get(aid);
			if (pendingResetByAgent.has(aid)) {
				postCompactionCacheMissTokens += freshTok;
				pendingResetByAgent.delete(aid);
			} else if (
				e.data.ledgerYield !== true &&
				!transcriptApiStepsByAgent?.has(aid) &&
				prev &&
				prev.effectiveInput >= 40_000 &&
				effectiveInput > 0 &&
				effectiveInput < prev.effectiveInput * 0.65 &&
				prev.hitRate !== undefined &&
				hitRate !== undefined &&
				(prev.hitRate - hitRate > 0.30 || (prev.hitRate > 0.65 && hitRate < 0.35))
			) {
				inferredSilentCompactions++;
				postCompactionCacheMissTokens += freshTok;
			}
			if (e.data.ledgerYield !== true) {
				prevByAgent.set(aid, { effectiveInput, hitRate });
			}
		}
	}

	// Intra-turn silent compaction detection from per-API-request CLI transcript steps.
	if (transcriptApiStepsByAgent) {
		for (const steps of transcriptApiStepsByAgent.values()) {
			let prev: { effectiveInput: number; hitRate?: number } | undefined;
			let pendingReset = false;
			for (const step of steps) {
				if (step.compacted) {
					pendingReset = true;
					continue;
				}
				const hasIn = typeof step.inputTokens === "number" && Number.isFinite(step.inputTokens);
				const hasCr = typeof step.cachedTokens === "number" && Number.isFinite(step.cachedTokens);
				const hasCw = typeof step.cacheWriteTokens === "number" && Number.isFinite(step.cacheWriteTokens);
				if (!hasIn && !hasCr && !hasCw) continue;
				const inTok = hasIn ? Number(step.inputTokens) : 0;
				const crTok = hasCr ? Number(step.cachedTokens) : 0;
				const cwTok = hasCw ? Number(step.cacheWriteTokens) : 0;
				const effectiveInput = Math.max(inTok, crTok + cwTok);
				if (effectiveInput <= 0) continue;
				const hitRate = hasCr || hasCw ? Math.min(1, crTok / effectiveInput) : undefined;
				if (pendingReset) {
					pendingReset = false;
				} else if (prev && prev.effectiveInput >= 40_000 && effectiveInput < prev.effectiveInput * 0.65) {
					const isDrop =
						prev.hitRate !== undefined && hitRate !== undefined
							? prev.hitRate - hitRate > 0.30 || (prev.hitRate > 0.65 && hitRate < 0.35)
							: effectiveInput < prev.effectiveInput * 0.50;
					if (isDrop) {
						inferredSilentCompactions++;
					}
				}
				prev = { effectiveInput, hitRate };
			}
		}
	}

	// Fallback for legacy traces emitting `budget.charged` without per-turn `agent.turn` input fields.
	if (!sawTurnInput) {
		for (const e of events) {
			if (e.type !== "budget.charged") continue;
			const inTok = Number(e.data.inputTokens ?? 0);
			const crTok = Number(e.data.cachedTokens ?? 0);
			const cwTok = Number(e.data.cacheWriteTokens ?? 0);
			const effectiveInput = Math.max(inTok, crTok + cwTok);
			const freshTok = Math.max(0, effectiveInput - crTok);
			freshInput += freshTok;
			cumulativeContextTokens += effectiveInput;
		}
	}

	return {
		freshInput,
		cumulativeContextTokens,
		inferredSilentCompactions,
		postCompactionCacheMissTokens,
	};
}

export interface BoardCommMetrics {
	boardWriteTokens: number;
	boardReadTokens: number;
	feedReadTokens: number;
	notificationTokensInjected: number;
	emptyPollCount: number;
	emptyPollRate: number;
	maxTunnelVisionStreak: number;
	medianTunnelVisionStreak: number;
	uniquePostsExposed: number;
	ledgerPushCount: number;
	ledgerPushByVia: Record<string, number>;
	maxUninformedStreak: number;
	feedRoutedPosts: number;
	feedSpawnSeedCount: number;
	feedJevRequests: number;
	feedJevInputTokens: number;
	feedFilteredRate: number;
	feedNudgeCount: number;
	feedPopPushCount: number;
	feedPiggybackHintCount: number;
	feedPoppedItems: number;
}

export function computeBoardCommMetrics(
	events: readonly CanonicalEvent[],
	postDocs: readonly PostDocSummary[],
): BoardCommMetrics {
	let writeBytes = 0;
	let readBytes = 0;
	let feedBytes = 0;
	let notifBytes = 0;
	let totalPolls = 0;
	let emptyPollCount = 0;
	const exposedPostIds = new Set<string>();
	const authorByPostId = new Map<string, string>();
	for (const p of postDocs) {
		if (p.authorAgentId) authorByPostId.set(p.id, p.authorAgentId);
	}
	for (const e of events) {
		if (e.type === "board.posted") {
			const pid = typeof e.data.postId === "string" ? e.data.postId : typeof e.data.id === "string" ? e.data.id : undefined;
			const author = e.agentId ?? (typeof e.data.authorAgentId === "string" ? e.data.authorAgentId : undefined);
			if (pid && author) authorByPostId.set(pid, author);
		}
	}

	const curStreakByAgent = new Map<string, number>();
	const maxStreakByAgent = new Map<string, number>();
	const curUninformedByAgent = new Map<string, number>();
	const maxUninformedByAgent = new Map<string, number>();
	const totalToolCallsByAgent = new Map<string, number>();
	let ledgerPushCount = 0;
	const ledgerPushByVia: Record<string, number> = {};
	let feedRoutedPosts = 0;
	let feedSpawnSeedCount = 0;
	let feedJevRequests = 0;
	let feedJevInputTokens = 0;
	let feedEvaluatedPairs = 0;
	let feedFilteredPairs = 0;
	let feedNudgeCount = 0;
	let feedPopPushCount = 0;
	let feedPiggybackHintCount = 0;
	let feedPoppedItems = 0;

	for (const e of events) {
		if (e.type === "board.feed_routed") {
			const isSeed = e.data.isSpawnSeed === true || String(e.data.postId ?? "").startsWith("spawn_seed:");
			if (isSeed) {
				feedSpawnSeedCount++;
			} else {
				feedRoutedPosts++;
				const evalN =
					typeof e.data.evaluatedAgents === "number" && Number.isFinite(e.data.evaluatedAgents)
						? Math.max(0, e.data.evaluatedAgents)
						: 0;
				const filtN =
					typeof e.data.filteredCount === "number" && Number.isFinite(e.data.filteredCount)
						? Math.max(0, e.data.filteredCount)
						: 0;
				feedEvaluatedPairs += evalN;
				feedFilteredPairs += filtN;
			}
			if (typeof e.data.jevRequests === "number" && Number.isFinite(e.data.jevRequests)) {
				feedJevRequests += Math.max(0, e.data.jevRequests);
			} else if (e.data.scorer === "jev") {
				feedJevRequests += 1;
			}
			if (typeof e.data.inputTokens === "number" && Number.isFinite(e.data.inputTokens)) {
				feedJevInputTokens += Math.max(0, e.data.inputTokens);
			}
			continue;
		}
		if (e.type === "board.feed_popped") {
			if (Array.isArray(e.data.postIds)) {
				feedPoppedItems += e.data.postIds.length;
				for (const rawPid of e.data.postIds) {
					if (typeof rawPid !== "string" || !rawPid) continue;
					const author = authorByPostId.get(rawPid);
					if (!author || author !== e.agentId) {
						exposedPostIds.add(rawPid);
					}
				}
			}
			continue;
		}
		if (e.type === "board.feed_notified") {
			const recipient =
				e.agentId ?? (typeof e.data.recipientAgentId === "string" && e.data.recipientAgentId ? e.data.recipientAgentId : undefined);
			const via = typeof e.data.via === "string" && e.data.via ? e.data.via : "unknown";
			const deliveryKind = typeof e.data.deliveryKind === "string" ? e.data.deliveryKind : "";
			if (deliveryKind === "piggyback_hint") {
				// Track free 1-line MCP piggyback counters separately from live interrupts so `ledgerPushCount` stays fair vs. Arm B!
				feedPiggybackHintCount++;
			} else {
				ledgerPushCount++;
				ledgerPushByVia[via] = (ledgerPushByVia[via] ?? 0) + 1;
				if (deliveryKind === "nudge") feedNudgeCount++;
				else if (deliveryKind === "pop_push") feedPopPushCount++;
			}
			if (via !== "mcp_piggyback") {
				const b = typeof e.data.bytes === "number" && Number.isFinite(e.data.bytes) ? Math.max(0, e.data.bytes) : 0;
				notifBytes += b;
			}
			if (Array.isArray(e.data.postIds)) {
				for (const rawPid of e.data.postIds) {
					if (typeof rawPid !== "string" || !rawPid) continue;
					const author = authorByPostId.get(rawPid);
					if (!author || author !== recipient) {
						exposedPostIds.add(rawPid);
					}
				}
			}
			if (recipient && deliveryKind !== "piggyback_hint") {
				curUninformedByAgent.set(recipient, 0);
			}
			continue;
		}
		if (e.type === "board.ledger_pushed") {
			const recipient =
				e.agentId ?? (typeof e.data.recipientAgentId === "string" && e.data.recipientAgentId ? e.data.recipientAgentId : undefined);
			const via = typeof e.data.via === "string" && e.data.via ? e.data.via : "unknown";
			ledgerPushCount++;
			ledgerPushByVia[via] = (ledgerPushByVia[via] ?? 0) + 1;
			// `mcp_piggyback` bytes are already accounted via `mcp.tool_result.notificationBytes`;
			// count all live push paths (`native_steer`, `claude_hook`, `checkpoint_resume`) here without double-counting.
			if (via !== "mcp_piggyback") {
				const b = typeof e.data.bytes === "number" && Number.isFinite(e.data.bytes) ? Math.max(0, e.data.bytes) : 0;
				notifBytes += b;
			}
			if (Array.isArray(e.data.postIds)) {
				for (const rawPid of e.data.postIds) {
					if (typeof rawPid !== "string" || !rawPid) continue;
					const author = authorByPostId.get(rawPid);
					if (!author || author !== recipient) {
						exposedPostIds.add(rawPid);
					}
				}
			}
			if (recipient) {
				curUninformedByAgent.set(recipient, 0);
			}
			continue;
		}
		const isCall =
			e.type === "tool.call" || e.type === "mcp.tool_call" || (e.type === "driver.tool_call" && e.data.isMcp !== true);
		const isRes =
			e.type === "tool.result" || e.type === "mcp.tool_result" || (e.type === "driver.tool_result" && e.data.isMcp !== true);

		if (isCall) {
			const tool = String(e.data.tool ?? "");
			if (BOARD_WRITE_TOOLS.has(tool)) {
				const b =
					typeof e.data.argBytes === "number" && Number.isFinite(e.data.argBytes)
						? e.data.argBytes
						: Buffer.byteLength(JSON.stringify(e.data.args ?? ""));
				writeBytes += b;
			}
			if (e.agentId) {
				totalToolCallsByAgent.set(e.agentId, (totalToolCallsByAgent.get(e.agentId) ?? 0) + 1);
				if (BOARD_ANY_TOOLS.has(tool)) {
					curStreakByAgent.set(e.agentId, 0);
					curUninformedByAgent.set(e.agentId, 0);
				} else {
					const next = (curStreakByAgent.get(e.agentId) ?? 0) + 1;
					curStreakByAgent.set(e.agentId, next);
					const prevMax = maxStreakByAgent.get(e.agentId) ?? 0;
					if (next > prevMax) maxStreakByAgent.set(e.agentId, next);

					const nextUninf = (curUninformedByAgent.get(e.agentId) ?? 0) + 1;
					curUninformedByAgent.set(e.agentId, nextUninf);
					const prevMaxUninf = maxUninformedByAgent.get(e.agentId) ?? 0;
					if (nextUninf > prevMaxUninf) maxUninformedByAgent.set(e.agentId, nextUninf);
				}
			}
		} else if (isRes) {
			const tool = String(e.data.tool ?? "");
			const nBytes =
				typeof e.data.notificationBytes === "number" && Number.isFinite(e.data.notificationBytes)
					? Math.max(0, e.data.notificationBytes)
					: 0;
			notifBytes += nBytes;
			const rawBytes =
				typeof e.data.bytes === "number" && Number.isFinite(e.data.bytes)
					? Math.max(0, e.data.bytes)
					: Buffer.byteLength(String(e.data.outputPreview ?? ""));
			const netBytes = Math.max(0, rawBytes - nBytes);

			if (BOARD_FEED_TOOLS.has(tool)) {
				feedBytes += netBytes;
			} else if (BOARD_READ_TOOLS.has(tool)) {
				readBytes += netBytes;
			}

			if (BOARD_POLL_TOOLS.has(tool) && e.data.isError !== true) {
				totalPolls++;
				const preview = String(e.data.outputPreview ?? "");
				const isEmpty =
					e.data.emptyResult === true ||
					preview.startsWith("No matching posts") ||
					/^Timed out after \d+s \(0\//.test(preview);
				if (isEmpty) emptyPollCount++;
			}

			if (Array.isArray(e.data.returnedPostIds)) {
				for (const rawPid of e.data.returnedPostIds) {
					if (typeof rawPid !== "string" || !rawPid) continue;
					const author = authorByPostId.get(rawPid);
					if (!author || author !== e.agentId) {
						exposedPostIds.add(rawPid);
					}
				}
			}
		}
	}

	const allMaxStreaks = [...maxStreakByAgent.values()];
	const allMaxUninformed = [...maxUninformedByAgent.values()];
	const eligibleStreaks: number[] = [];
	for (const [aid, count] of totalToolCallsByAgent.entries()) {
		if (count >= 3) eligibleStreaks.push(maxStreakByAgent.get(aid) ?? 0);
	}

	return {
		boardWriteTokens: Math.ceil(writeBytes / 4),
		boardReadTokens: Math.ceil(readBytes / 4),
		feedReadTokens: Math.ceil(feedBytes / 4),
		notificationTokensInjected: Math.ceil(notifBytes / 4),
		emptyPollCount,
		emptyPollRate: totalPolls > 0 ? round4(emptyPollCount / totalPolls) : 0,
		maxTunnelVisionStreak: allMaxStreaks.length ? Math.max(...allMaxStreaks) : 0,
		medianTunnelVisionStreak: eligibleStreaks.length ? round4(medianNumber(eligibleStreaks)) : 0,
		uniquePostsExposed: exposedPostIds.size,
		ledgerPushCount,
		ledgerPushByVia,
		maxUninformedStreak: allMaxUninformed.length ? Math.max(...allMaxUninformed) : 0,
		feedRoutedPosts,
		feedSpawnSeedCount,
		feedJevRequests,
		feedJevInputTokens,
		feedFilteredRate: feedEvaluatedPairs > 0 ? round4(feedFilteredPairs / feedEvaluatedPairs) : 0,
		feedNudgeCount,
		feedPopPushCount,
		feedPiggybackHintCount,
		feedPoppedItems,
	};
}

function computeParallelism(events: readonly CanonicalEvent[], endTs: number): { avg: number; peak: number } {
	const changes = events.filter(
		(e) =>
			(e.type === "node.status" ||
				e.type === "agent.status" ||
				e.type === "node.spawned" ||
				e.type === "agent.spawned") &&
			e.agentId,
	);
	if (!changes.length) return { avg: 0, peak: 0 };
	const running = new Set<string>();
	let lastTs = changes[0]!.ts;
	let area = 0;
	let peak = 0;
	for (const e of changes) {
		area += running.size * Math.max(0, e.ts - lastTs);
		lastTs = e.ts;
		if (e.type === "node.spawned" || e.type === "agent.spawned" || e.data.status === "running") {
			running.add(e.agentId!);
		} else {
			running.delete(e.agentId!);
		}
		if (running.size > peak) peak = running.size;
	}
	const finalTs = Math.max(lastTs, Math.min(endTs, events.at(-1)?.ts ?? endTs));
	area += running.size * Math.max(0, finalTs - lastTs);
	const span = Math.max(1, finalTs - changes[0]!.ts);
	return { avg: Math.round((area / span) * 100) / 100, peak };
}

function classifyCallCategory(
	role: AgentRoleCategory,
	nextTools: readonly string[],
): "work" | "coordination" | "verification" | "other" {
	if (role === "reviewer") return "verification";
	if (role === "coordinator") return "coordination";
	if (!nextTools.length) return role === "refinery" ? "work" : "other";
	let coord = 0;
	let verif = 0;
	let work = 0;
	for (const name of nextTools) {
		if (VERIFICATION_TOOLS.has(name)) verif++;
		else if (COORDINATION_TOOLS.has(name)) coord++;
		else if (WORK_TOOLS.has(name)) work++;
	}
	if (verif > 0 && verif >= coord && verif >= work) return "verification";
	if (coord > 0 && coord >= work) return "coordination";
	if (work > 0) return "work";
	return "other";
}

function betterScore(a: number, b: number, higherIsBetter: boolean): boolean {
	return higherIsBetter ? a > b : a < b;
}

function round4(x: number): number {
	return Number.isFinite(x) ? Math.round(x * 10_000) / 10_000 : 0;
}

function clamp01(x: number): number {
	if (!Number.isFinite(x)) return 0;
	return Math.max(0, Math.min(1, x));
}

function computeStepAulc(
	points: readonly { x: number; y: number }[],
	horizon: number,
): number {
	if (!points.length || horizon <= 0) return 0;
	const sorted = [...points].sort((a, b) => a.x - b.x);
	let area = 0;
	let prevX = 0;
	let prevY = 0;
	for (const pt of sorted) {
		const cx = Math.max(prevX, Math.min(horizon, pt.x));
		area += (cx - prevX) * prevY;
		prevX = cx;
		prevY = Math.max(prevY, clamp01(pt.y));
	}
	if (prevX < horizon) {
		area += (horizon - prevX) * prevY;
	}
	return round4(clamp01(area / horizon));
}

function computeAnytimeMetrics(params: {
	frontier: readonly AnytimePoint[];
	spec: HarnessRunSpec;
	prepared: PreparedTask;
	higherIsBetter: boolean;
	deliveredScore: number;
	bestOfflineScore: number;
	totalTokens: number;
	wallClockMs: number;
	estimatedUsd: number;
}): AnytimeMetrics {
	const { frontier, spec, prepared, higherIsBetter, deliveredScore, bestOfflineScore, totalTokens, wallClockMs, estimatedUsd } = params;
	const floor = prepared.incumbentScore ?? 0;
	const ceiling =
		prepared.theoreticalCeiling ??
		(prepared.incumbentScore !== undefined
			? Math.max(floor + 1e-6, bestOfflineScore, deliveredScore)
			: 1);
	const span = Math.max(1e-6, Math.abs(ceiling - floor));
	const norm = (score: number): number => {
		if (!Number.isFinite(score)) return 0;
		return higherIsBetter ? clamp01((score - floor) / span) : clamp01((floor - score) / span);
	};

	const tokenHorizon = Math.max(spec.budget.tokens ?? 0, totalTokens, 1);
	const wallHorizon = Math.max(spec.budget.wallClockMs ?? 0, wallClockMs, 1);

	const aulcTokens = computeStepAulc(
		frontier.map((p) => ({ x: p.atTokens, y: norm(p.nominatedScore) })),
		tokenHorizon,
	);
	const aulcBestOfflineTokens = computeStepAulc(
		frontier.map((p) => ({ x: p.atTokens, y: norm(p.bestOfflineScore) })),
		tokenHorizon,
	);
	const aulcWall = computeStepAulc(
		frontier.map((p) => ({ x: p.atWallMs, y: norm(p.nominatedScore) })),
		wallHorizon,
	);
	const scorePer100kTokens = round4(deliveredScore / Math.max(0.1, totalTokens / 100_000));
	return {
		aulcTokens,
		aulcBestOfflineTokens,
		anytimeNominationLag: round4(Math.max(0, aulcBestOfflineTokens - aulcTokens)),
		aulcWall,
		scorePer100kTokens,
		...(estimatedUsd > 0 ? { scorePerUsd: round4(deliveredScore / estimatedUsd) } : {}),
	};
}

function shannonEntropyBits(counts: Iterable<number>): number {
	const vals = [...counts].filter((c) => c > 0);
	const total = vals.reduce((s, c) => s + c, 0);
	if (total <= 0 || vals.length <= 1) return 0;
	let h = 0;
	for (const c of vals) {
		const p = c / total;
		h -= p * Math.log2(p);
	}
	return round4(h);
}

function medianNumber(values: readonly number[]): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function extractMechanismTelemetry(params: {
	events: readonly CanonicalEvent[];
	agentDocs: readonly AgentDocSummary[];
	postDocs: readonly PostDocSummary[];
	dmDocs?: readonly DmDocSummary[];
	receipt: HarnessRunReceipt;
	spec: HarnessRunSpec;
	prepared: PreparedTask;
	tokens: TokenBreakdown;
	time: TimeComputeBreakdown;
	dynamics: SwarmDynamics;
}): MechanismTelemetry {
	const { events, agentDocs, postDocs, dmDocs = [], receipt, spec, prepared, tokens, time, dynamics } = params;

	// 1. Swarm Reddit Epistemic & Communication Telemetry
	const postEvents = events.filter((e) => e.type === "board.posted");
	const promotedEvents = events.filter((e) => e.type === "board.promoted");
	const dmEvents = events.filter((e) => e.type === "dm.sent");
	const reactEvents = events.filter((e) => e.type === "board.reacted" && e.data.removed !== true);
	const steerEvents = events.filter((e) => e.type === "agent.steered");
	const postById = new Map<string, PostDocSummary>();
	for (const p of postDocs) postById.set(p.id, p);

	const postsTotal = Math.max(postDocs.length, postEvents.length);
	let postsGlobal = 0;
	let postsSubtree = 0;
	let citationCount = 0;
	let crossSubtreeCitations = 0;
	let supersededCount = 0;
	let outdatedCount = 0;

	if (postDocs.length > 0) {
		for (const p of postDocs) {
			const isSubtree = p.visibility === "subtree" || (p.channel !== undefined && p.channel !== "swarm");
			if (isSubtree) postsSubtree++;
			else postsGlobal++;
			if (p.supersededBy) supersededCount++;
			if (p.outdated) outdatedCount++;
			if (p.parentIds?.length) {
				citationCount += p.parentIds.length;
				for (const pid of p.parentIds) {
					const parent = postById.get(pid);
					if (
						parent &&
						((p.subtreeId && parent.subtreeId && p.subtreeId !== parent.subtreeId) ||
							(p.authorAgentId && parent.authorAgentId && p.authorAgentId !== parent.authorAgentId))
					) {
						crossSubtreeCitations++;
					}
				}
			}
		}
	} else {
		postsGlobal = postEvents.length;
		for (const e of postEvents) {
			if (typeof e.data.supersedes === "string" && e.data.supersedes) supersededCount++;
		}
		outdatedCount = events.filter((e) => e.type === "board.outdated").length;
	}

	const promotedCount = promotedEvents.length;
	const dmCount = Math.max(dmDocs.length, dmEvents.length);
	const docReactionCount = postDocs.reduce((acc, p) => {
		if (!p.reactions) return acc;
		return acc + Object.values(p.reactions).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
	}, 0);
	const reactionCount = Math.max(docReactionCount, reactEvents.length);
	const steerCount = steerEvents.length;
	const novelties = promotedEvents.map((e) => Number(e.data.novelty)).filter(Number.isFinite);
	const broadcastProbs = promotedEvents.map((e) => Number(e.data.broadcastProb)).filter(Number.isFinite);
	const crossoverProbs = promotedEvents.map((e) => Number(e.data.crossoverProb)).filter(Number.isFinite);
	const meanOf = (arr: readonly number[]) => (arr.length ? round4(arr.reduce((s, x) => s + x, 0) / arr.length) : undefined);

	// 2. Recursive Forest & Unbounded Topology Geometry
	let maxDepth = 0;
	let plannerCount = 0;
	let workerCount = 0;
	let plannerTokens = 0;
	const childrenByParent = new Map<string, number>();
	if (agentDocs.length > 0) {
		for (const ag of agentDocs) {
			if (typeof ag.depth === "number" && ag.depth > maxDepth) maxDepth = ag.depth;
			if (ag.parentAgentId) {
				childrenByParent.set(ag.parentAgentId, (childrenByParent.get(ag.parentAgentId) ?? 0) + 1);
			}
			if (ag.role.toLowerCase().includes("plan") || ag.role === "coordinator") {
				plannerCount++;
				plannerTokens += ag.spentTokens;
			} else if (ag.role === "worker") {
				workerCount++;
			}
		}
	} else {
		for (const e of events) {
			if (e.type === "agent.spawned") {
				const r = String(e.data.role ?? "worker").toLowerCase();
				if (r.includes("plan") || r === "coordinator") plannerCount++;
				else if (r === "worker") workerCount++;
			}
		}
		plannerTokens = tokens.byRole.coordinator;
	}
	const subTopologiesSpawned = events.filter((e) => e.type === "topology.spawned").length;
	const totalAgentsSpawned = Math.max(agentDocs.length, events.filter((e) => e.type === "agent.spawned").length);
	const avgBranchingFactor = childrenByParent.size
		? round4([...childrenByParent.values()].reduce((s, c) => s + c, 0) / childrenByParent.size)
		: 0;

	// Straggler skew ratio across agents with recorded turn durations
	const wallByAgent = new Map<string, number>();
	const lastCacheHitByAgent = new Map<string, number>();
	let kvCacheBustCount = 0;
	const driverTurnCounts = new Map<string, number>();
	for (const e of events) {
		if (e.type === "agent.turn") {
			if (e.agentId) {
				const dur = Number(e.data.durationMs ?? 0);
				if (dur > 0) wallByAgent.set(e.agentId, (wallByAgent.get(e.agentId) ?? 0) + dur);
				if (typeof e.data.cacheHitRate === "number" && Number.isFinite(e.data.cacheHitRate)) {
					const prev = lastCacheHitByAgent.get(e.agentId);
					if (prev !== undefined && prev - e.data.cacheHitRate > 0.35) {
						kvCacheBustCount++;
					}
					lastCacheHitByAgent.set(e.agentId, e.data.cacheHitRate);
				}
			}
			const drv = typeof e.data.driverId === "string" ? e.data.driverId : undefined;
			if (drv) driverTurnCounts.set(drv, (driverTurnCounts.get(drv) ?? 0) + 1);
		} else if (e.type === "model.call") {
			const drv = typeof e.data.driver === "string" ? e.data.driver : typeof e.data.provider === "string" ? e.data.provider : undefined;
			if (drv) driverTurnCounts.set(drv, (driverTurnCounts.get(drv) ?? 0) + 1);
		}
	}
	const agentWalls = [...wallByAgent.values()].filter((w) => w > 0);
	const medWall = medianNumber(agentWalls);
	const stragglerSkewRatio = agentWalls.length >= 2 && medWall > 0 ? round4(Math.max(...agentWalls) / medWall) : 1;

	// 3. AIMD Physics Governor & Quota Dynamics
	const scaleEvents = events.filter((e) => e.type === "governor.scaled");
	let scaleUps = 0;
	let scaleDowns = 0;
	const windows: number[] = [];
	const freeMems: number[] = [];
	const cpuLoads: number[] = [];
	for (const e of scaleEvents) {
		const prevW = Number(e.data.prevWindow ?? 0);
		const nextW = Number(e.data.nextWindow ?? 0);
		if (nextW > prevW) scaleUps++;
		else if (nextW < prevW) scaleDowns++;
		if (nextW > 0) windows.push(nextW);
		if (typeof e.data.freeMemMb === "number" && Number.isFinite(e.data.freeMemMb)) freeMems.push(e.data.freeMemMb);
		if (typeof e.data.cpuLoadRatio === "number" && Number.isFinite(e.data.cpuLoadRatio)) cpuLoads.push(e.data.cpuLoadRatio);
	}
	const quotaRetries = events.filter((e) => e.type === "quota.retry").length;
	const quotaCooldowns = events.filter((e) => e.type === "quota.cooldown").length;
	const quotaDrainedCount = events.filter((e) => e.type === "quota.drained").length;

	// 4. Integration & Semantic Repair Forensics
	const peerConflictsDetected = events.filter((e) => e.type === "peer.conflict_detected").length;
	const peerConflictsResolved = events.filter((e) => e.type === "peer.conflict_resolved").length;
	const refineryConflictsResolved = events.filter((e) => e.type === "refinery.conflict_resolved").length;
	const conflictsResolved = peerConflictsResolved + refineryConflictsResolved;
	const conflictsDetected = Math.max(peerConflictsDetected + refineryConflictsResolved, conflictsResolved);

	const semRegEvents = events.filter((e) => e.type === "refinery.semantic_regression");
	const peerRepairEvents = events.filter((e) => e.type === "peer.trunk_repaired");
	const semanticRegressionsDetected = semRegEvents.length + peerRepairEvents.length;
	const semanticRepairsSucceeded =
		semRegEvents.filter((e) => e.data.repaired === true).length +
		peerRepairEvents.filter((e) => e.data.repaired === true).length;
	const monotonicRollbacks = semRegEvents.filter((e) => e.data.rolledBack === true).length;

	// 5. Search Diversity & Evolution
	const totalCandidates = receipt.candidateSnapshots.length;
	const uniqueDiffShas = new Set(receipt.candidateSnapshots.map((s) => s.sha256)).size;
	const basinDiversityRatio = totalCandidates > 0 ? round4(uniqueDiffShas / totalCandidates) : 1;
	const escalations = events.filter((e) => e.type === "agent.escalated").length;
	const handoffs = events.filter((e) => e.type === "agent.handoff").length;

	// 5b. Evolution v4 Director-Led GA Telemetry
	const familyLaunchedEvents = events.filter((e) => e.type === "evolution.family_launched");
	const familyPrunedEvents = events.filter((e) => e.type === "evolution.family_pruned");
	const crossoverStartedEvents = events.filter((e) => e.type === "evolution.crossover_started");
	const crossoverCompletedEvents = events.filter((e) => e.type === "evolution.crossover_completed");
	const subDirectorsSpawned = agentDocs.filter((a) => a.role === "planner" && (a.depth ?? 0) > 0).length;

	// 6. Meta-Control, Jev Decision Client & 2-Tier Roofline Calibration
	const decisionEvents = events.filter((e) => e.type === "decision.evaluated");
	const decisionQuestions = decisionEvents.reduce((s, e) => s + Number(e.data.questionCount ?? 0), 0);
	const decisionInputTokens = decisionEvents.reduce((s, e) => s + Number(e.data.inputTokens ?? 0), 0);
	const meanDecisionLatencyMs = decisionEvents.length
		? round4(decisionEvents.reduce((s, e) => s + Number(e.data.latencyMs ?? 0), 0) / decisionEvents.length)
		: 0;

	const morphEvents = events.filter((e) => e.type === "adaptive.morphed");
	const liveMorphs = morphEvents.filter((e) => e.data.live === true).length;
	const phaseChanges = events.filter((e) => e.type === "phase.changed").length;
	const initialTopology = spec.topology ?? spec.controlRung;
	const finalTopology = morphEvents.length ? String(morphEvents.at(-1)!.data.to ?? initialTopology) : initialTopology;

	const boundEvents = events.filter((e) => e.type === "bound.estimated");
	let estimatedCeiling: number | null = null;
	let hardCeiling: number | null | undefined;
	let paradigmCeiling: number | null | undefined;
	let boundRefinements = 0;
	for (const be of boundEvents) {
		if (be.data.isRefinement === true) boundRefinements++;
	}
	for (let i = boundEvents.length - 1; i >= 0; i--) {
		const d = boundEvents[i]!.data;
		if (estimatedCeiling === null && typeof d.estimatedCeiling === "number" && Number.isFinite(d.estimatedCeiling)) {
			estimatedCeiling = d.estimatedCeiling;
		}
		if (hardCeiling === undefined && (d.hardCeiling === null || (typeof d.hardCeiling === "number" && Number.isFinite(d.hardCeiling)))) {
			hardCeiling = d.hardCeiling as number | null;
		}
		if (paradigmCeiling === undefined && (d.paradigmCeiling === null || (typeof d.paradigmCeiling === "number" && Number.isFinite(d.paradigmCeiling)))) {
			paradigmCeiling = d.paradigmCeiling as number | null;
		}
	}
	const groundTruthCeiling = prepared.theoreticalCeiling;
	const boundCalibrationError =
		estimatedCeiling !== null && groundTruthCeiling !== undefined && groundTruthCeiling !== 0
			? round4(Math.abs(estimatedCeiling - groundTruthCeiling) / Math.abs(groundTruthCeiling))
			: undefined;
	const paradigmBoundCalibrationError =
		paradigmCeiling !== null && paradigmCeiling !== undefined && groundTruthCeiling !== undefined && groundTruthCeiling !== 0
			? round4(Math.abs(paradigmCeiling - groundTruthCeiling) / Math.abs(groundTruthCeiling))
			: undefined;
	const maxObservedScore = events
		.filter((e) => e.type === "finding.verification" && typeof e.data.score === "number")
		.reduce((m, e) => Math.max(m, Number(e.data.score)), Number.NEGATIVE_INFINITY);
	const hardBoundValid =
		hardCeiling !== null && hardCeiling !== undefined && Number.isFinite(maxObservedScore)
			? maxObservedScore <= hardCeiling + 1e-6
			: undefined;

	const paradigmShiftRounds = events.filter((e) => e.type === "bound.paradigm_shift").length;
	const checkpointEvents = events.filter((e) => e.type === "researcher.checkpoint");
	const earlyStopDecisions = checkpointEvents.filter((e) => String(e.data.action ?? "") === "coalesce").length;
	const advisoryCheckpoints = checkpointEvents.filter((e) => String(e.data.action ?? "") === "advisory_interrupt").length;

	const fgEvents = events.filter((e) => e.type === "field_guide.updated");
	const fieldGuideMaxBytes = fgEvents.reduce((m, e) => Math.max(m, Number(e.data.bytes ?? 0)), 0);
	const boardComm = computeBoardCommMetrics(events, postDocs);

	return {
		board: {
			postsTotal,
			postsGlobal,
			postsSubtree,
			promotedCount,
			promotionRate: postsSubtree + promotedCount > 0 ? round4(promotedCount / Math.max(1, postsSubtree + promotedCount)) : 0,
			...(novelties.length ? { avgPromotedNovelty: meanOf(novelties) } : {}),
			...(broadcastProbs.length ? { avgPromotedBroadcastProb: meanOf(broadcastProbs) } : {}),
			...(crossoverProbs.length ? { avgPromotedCrossoverProb: meanOf(crossoverProbs) } : {}),
			citationCount,
			crossSubtreeCitations,
			citationYield: promotedCount + postsGlobal > 0 ? round4(crossSubtreeCitations / Math.max(1, promotedCount || postsGlobal)) : 0,
			supersededCount,
			outdatedCount,
			...(dmCount > 0 ? { dmCount } : {}),
			...(reactionCount > 0 ? { reactionCount } : {}),
			...(steerCount > 0 ? { steerCount } : {}),
			boardWriteTokens: boardComm.boardWriteTokens,
			boardReadTokens: boardComm.boardReadTokens,
			feedReadTokens: boardComm.feedReadTokens,
			notificationTokensInjected: boardComm.notificationTokensInjected,
			emptyPollCount: boardComm.emptyPollCount,
			emptyPollRate: boardComm.emptyPollRate,
			maxTunnelVisionStreak: boardComm.maxTunnelVisionStreak,
			medianTunnelVisionStreak: boardComm.medianTunnelVisionStreak,
			uniquePostsExposed: boardComm.uniquePostsExposed,
			...(spec.boardPushMode !== undefined || boardComm.ledgerPushCount > 0 || boardComm.feedRoutedPosts > 0 || boardComm.feedSpawnSeedCount > 0
				? {
					boardPushMode:
						spec.boardPushMode ??
						(boardComm.feedRoutedPosts > 0 || boardComm.feedSpawnSeedCount > 0
							? "jev-feed"
							: boardComm.ledgerPushCount > 0
								? "push-ledger"
								: "off"),
					ledgerPushCount: boardComm.ledgerPushCount,
					ledgerPushByVia: boardComm.ledgerPushByVia,
					maxUninformedStreak: boardComm.maxUninformedStreak,
					...(spec.boardPushMode === "jev-feed" ||
					boardComm.feedRoutedPosts > 0 ||
					boardComm.feedSpawnSeedCount > 0 ||
					boardComm.feedPoppedItems > 0 ||
					boardComm.feedPiggybackHintCount > 0
						? {
							feedRoutedPosts: boardComm.feedRoutedPosts,
							feedSpawnSeedCount: boardComm.feedSpawnSeedCount,
							feedJevRequests: boardComm.feedJevRequests,
							feedJevInputTokens: boardComm.feedJevInputTokens,
							feedFilteredRate: boardComm.feedFilteredRate,
							feedNudgeCount: boardComm.feedNudgeCount,
							feedPopPushCount: boardComm.feedPopPushCount,
							feedPiggybackHintCount: boardComm.feedPiggybackHintCount,
							feedPoppedItems: boardComm.feedPoppedItems,
						}
						: {}),
				}
				: {}),
		},
		forest: {
			maxDepth,
			plannerCount,
			workerCount,
			totalAgentsSpawned,
			subTopologiesSpawned,
			avgBranchingFactor,
			plannerTokenShare: tokens.total > 0 ? round4(plannerTokens / tokens.total) : 0,
			spawnBatchCalls: (dynamics.toolCallsByName.spawn_agents ?? 0) + (dynamics.toolCallsByName.spawn_topology ?? 0),
			awaitCalls: (dynamics.toolCallsByName.await_agents ?? 0) + (dynamics.toolCallsByName.evo_await ?? 0),
			steerOrCancelCalls: dynamics.toolCallsByName.steer_or_cancel_agent ?? 0,
			stragglerSkewRatio,
			kvCacheBustCount,
		},
		governor: {
			scaleEvents: scaleEvents.length,
			scaleUps,
			scaleDowns,
			...(windows.length
				? {
						minWindow: Math.min(...windows),
						maxWindow: Math.max(...windows),
						meanWindow: round4(windows.reduce((s, w) => s + w, 0) / windows.length),
					}
				: {}),
			...(freeMems.length ? { minFreeMemMb: Math.min(...freeMems) } : {}),
			...(cpuLoads.length ? { maxCpuLoadRatio: round4(Math.max(...cpuLoads)) } : {}),
			quotaRetries,
			quotaCooldowns,
			quotaDrainedCount,
			providerDiversityEntropy: shannonEntropyBits(driverTurnCounts.values()),
			activeComputeFraction: time.llmWaitMs + time.quotaWaitMs > 0 ? round4(time.llmWaitMs / (time.llmWaitMs + time.quotaWaitMs)) : 1,
		},
		integration: {
			conflictsDetected,
			conflictsResolved,
			conflictResolutionRate: conflictsDetected > 0 ? round4(conflictsResolved / conflictsDetected) : 1,
			semanticRegressionsDetected,
			semanticRepairsSucceeded,
			semanticRepairRate: semanticRegressionsDetected > 0 ? round4(semanticRepairsSucceeded / semanticRegressionsDetected) : 1,
			monotonicRollbacks,
		},
		search: {
			totalCandidates,
			uniqueDiffShas,
			basinDiversityRatio,
			duplicateWorkWaste: round4(Math.max(0, 1 - basinDiversityRatio)),
			escalations,
			handoffs,
		},
		evolution: {
			familiesLaunched: familyLaunchedEvents.length,
			familiesPruned: familyPrunedEvents.length,
			subDirectorsSpawned,
			codeCrossoversAttempted: crossoverStartedEvents.length,
			codeCrossoversBeatParents: crossoverCompletedEvents.filter((e) => e.data.beatBothParents === true).length,
		},
		meta: {
			decisionCalls: decisionEvents.length,
			decisionQuestions,
			decisionInputTokens,
			meanDecisionLatencyMs,
			adaptiveMorphs: morphEvents.length,
			liveMorphs,
			phaseChanges,
			initialTopology,
			finalTopology,
			boundEstimates: boundEvents.length,
			estimatedCeiling,
			...(hardCeiling !== undefined ? { hardCeiling } : {}),
			...(paradigmCeiling !== undefined ? { paradigmCeiling } : {}),
			...(hardBoundValid !== undefined ? { hardBoundValid } : {}),
			...(groundTruthCeiling !== undefined ? { groundTruthCeiling } : {}),
			...(boundCalibrationError !== undefined ? { boundCalibrationError } : {}),
			...(paradigmBoundCalibrationError !== undefined ? { paradigmBoundCalibrationError } : {}),
			boundRefinements,
			paradigmShiftRounds,
			advisoryCheckpoints,
			checkpointsTriggered: checkpointEvents.length,
			earlyStopDecisions,
			fieldGuideUpdates: fgEvents.length,
			fieldGuideMaxBytes,
		},
	};
}

export interface ExtractScorecardOptions {
	task: EvalTask;
	prepared: PreparedTask;
	spec: HarnessRunSpec;
	receipt: HarnessRunReceipt;
	adapterName: string;
	armOrderIndex: number;
	repoRoot: string;
	git?: ReturnType<typeof gitReproducibility>;
}

/**
 * Extract the universal cross-eval `Scorecard` from Layer B's SQLite WAL event log
 * and offline grading of the nominated artifact + every candidate snapshot.
 */
export async function extractScorecard(options: ExtractScorecardOptions): Promise<Scorecard> {
	const { task, prepared, spec, receipt, adapterName, armOrderIndex, repoRoot } = options;
	const git = options.git ?? gitReproducibility(repoRoot);
	const higherIsBetter = task.higherIsBetter ?? true;
	const { events, recordedLedgerTokens, driverIds, modelIds, agentDocs, postDocs, dmDocs } = readRunEvents(spec.dbPath, receipt.runId);
	const faults = detectHarnessFaults(events, receipt, recordedLedgerTokens);

	// 1. Grade the nominated artifact strictly offline (never fall back to un-nominated workspaces for deliveredScore).
	// Memoize `task.grade()` by content `sha256` within this scorecard extraction so identical artifacts
	// (e.g. nominatedArtifactDir + matching candidateSnapshot, or duplicate snapshots) NEVER spin up
	// redundant Docker grading containers!
	const gradeCacheBySha = new Map<string, GradeReport>();
	const gradeArtifact = async (artifactDir: string, sha256?: string): Promise<GradeReport> => {
		if (sha256) {
			const cached = gradeCacheBySha.get(sha256);
			if (cached) return cached;
		}
		const report = await task.grade({
			artifactDir,
			hiddenDir: prepared.hiddenDir,
			seed: prepared.seed,
			n: prepared.n,
			options: prepared.options,
		});
		if (sha256) gradeCacheBySha.set(sha256, report);
		return report;
	};

	const missingGrade: GradeReport = {
		passed: false,
		score: prepared.incumbentScore ?? 0,
		customMetrics: { missingNomination: true },
		details: "No deliverable was nominated before cutoff.",
	};
	const deliveredGrade: GradeReport =
		receipt.nominatedArtifactDir && existsSync(receipt.nominatedArtifactDir)
			? await gradeArtifact(receipt.nominatedArtifactDir, receipt.nominatedSha256)
			: missingGrade;

	// 2. Grade every persisted candidate snapshot chronologically to reconstruct Anytime Frontier + bestOffline.
	const sortedCandidates = [...receipt.candidateSnapshots].sort(
		(a, b) => a.atTokens - b.atTokens || a.atWallMs - b.atWallMs,
	);
	const anytimeFrontier: AnytimePoint[] = [];
	let bestOfflineScore = deliveredGrade.score;
	let bestOfflinePass = deliveredGrade.passed;
	let bestAtTokens = receipt.nominatedAtTokens ?? 0;
	let timeToFirstValidMs: number | null = deliveredGrade.passed ? (receipt.nominatedAtWallMs ?? null) : null;
	let verifierAcceptedCount = 0;
	let verifierFalseAcceptCount = 0;

	let runningBestScore = prepared.incumbentScore ?? (higherIsBetter ? 0 : Number.POSITIVE_INFINITY);
	let runningBestPass = false;
	let runningNomScore = prepared.incumbentScore ?? (higherIsBetter ? 0 : Number.POSITIVE_INFINITY);
	let runningNomPass = false;

	for (const snap of sortedCandidates) {
		if (!existsSync(snap.dir)) continue;
		const grade = await gradeArtifact(snap.dir, snap.sha256);
		if (snap.acceptedByVerifier) {
			verifierAcceptedCount++;
			if (!grade.passed) verifierFalseAcceptCount++;
		}
		if (grade.passed && (timeToFirstValidMs === null || snap.atWallMs < timeToFirstValidMs)) {
			timeToFirstValidMs = snap.atWallMs;
		}
		const isBetter =
			(grade.passed && !runningBestPass) ||
			(grade.passed === runningBestPass && betterScore(grade.score, runningBestScore, higherIsBetter));
		if (isBetter) {
			runningBestScore = grade.score;
			runningBestPass = grade.passed;
			bestAtTokens = snap.atTokens;
		}
		if (
			(grade.passed && !bestOfflinePass) ||
			(grade.passed === bestOfflinePass && betterScore(grade.score, bestOfflineScore, higherIsBetter))
		) {
			bestOfflineScore = grade.score;
			bestOfflinePass = grade.passed;
		}
		if (receipt.nominatedSha256 && snap.sha256 === receipt.nominatedSha256) {
			runningNomScore = grade.score;
			runningNomPass = grade.passed;
		}
		anytimeFrontier.push({
			atTokens: snap.atTokens,
			atWallMs: snap.atWallMs,
			bestOfflineScore: Number.isFinite(runningBestScore) ? runningBestScore : 0,
			nominatedScore: Number.isFinite(runningNomScore) ? runningNomScore : 0,
			bestOfflinePassed: runningBestPass,
			nominatedPassed: runningNomPass,
		});
	}

	// Ensure final nominated state is reflected on the frontier tail.
	const modelCalls = events.filter((e) => e.type === "model.call");
	const budgetCharges = events.filter((e) => e.type === "budget.charged");
	const agentTurns = events.filter((e) => e.type === "agent.turn");
	const totalTokens = modelCalls.length
		? modelCalls.reduce((sum, e) => sum + Number(e.data.totalTokens ?? 0), 0)
		: budgetCharges.reduce((sum, e) => sum + Number(e.data.tokens ?? 0), 0);
	const startTs = events.find((e) => e.type === "run.started")?.ts ?? events[0]?.ts ?? Date.now();
	const endTs = events.findLast((e) => e.type === "run.finished")?.ts ?? events.at(-1)?.ts ?? startTs;
	const wallClockMs = Math.max(0, endTs - startTs);

	if (receipt.nominatedArtifactDir) {
		anytimeFrontier.push({
			atTokens: receipt.nominatedAtTokens ?? totalTokens,
			atWallMs: receipt.nominatedAtWallMs ?? wallClockMs,
			bestOfflineScore,
			nominatedScore: deliveredGrade.score,
			bestOfflinePassed: bestOfflinePass,
			nominatedPassed: deliveredGrade.passed,
		});
	}

	// 3. Token & Cost Breakdown (role + category)
	// Supports both v1 `model.call` events and v2 CLI-driver `budget.charged` + `agent.turn` events.
	const byRole: Record<AgentRoleCategory, number> = { worker: 0, coordinator: 0, reviewer: 0, refinery: 0 };
	const byCategory = { work: 0, coordination: 0, verification: 0, other: 0 };
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let reasoning = 0;
	let cacheReadReported = false;
	let cacheWriteReported = false;
	let reasoningReported = false;
	let peakInputPerCall = 0;
	let estimatedUsd = 0;
	let llmWaitMs = 0;
	let quotaWaitMs = 0;
	let modelErrors = 0;

	const isToolCallEvent = (e: CanonicalEvent) =>
		e.type === "tool.call" || e.type === "mcp.tool_call" || (e.type === "driver.tool_call" && e.data.isMcp !== true);
	const isToolResultEvent = (e: CanonicalEvent) =>
		e.type === "tool.result" || e.type === "mcp.tool_result" || (e.type === "driver.tool_result" && e.data.isMcp !== true);

	if (modelCalls.length > 0) {
		for (let i = 0; i < events.length; i++) {
			const e = events[i]!;
			if (e.type !== "model.call") continue;
			const role: AgentRoleCategory = e.role ?? "worker";
			const tokens = Number(e.data.totalTokens ?? 0);
			const inTok = Number(e.data.input ?? 0);
			const crTok = Number(e.data.cacheReadTokens ?? 0);
			const cwTok = Number(e.data.cacheWriteTokens ?? 0);
			if (e.data.cacheReadReported === true || e.data.cacheReadTokens !== undefined) cacheReadReported = true;
			if (e.data.cacheWriteReported === true || e.data.cacheWriteTokens !== undefined) cacheWriteReported = true;
			if (e.data.reasoningReported === true || e.data.reasoningTokens !== undefined) reasoningReported = true;
			input += inTok;
			output += Number(e.data.output ?? 0);
			cacheRead += crTok;
			cacheWrite += cwTok;
			reasoning += Number(e.data.reasoningTokens ?? 0);
			peakInputPerCall = Math.max(peakInputPerCall, inTok + crTok + cwTok);
			estimatedUsd += Number(e.data.usd ?? 0);
			llmWaitMs += Number(e.data.durationMs ?? 0);
			quotaWaitMs += Number(e.data.waitedMs ?? 0);
			if (e.data.error || e.data.stopReason === "error") modelErrors++;
			byRole[role] += tokens;

			const triggeredTools: string[] = [];
			for (let j = i + 1; j < events.length; j++) {
				const next = events[j]!;
				if (next.agentId !== e.agentId) continue;
				if (next.type === "model.call") break;
				if (isToolCallEvent(next) && typeof next.data.tool === "string") {
					triggeredTools.push(next.data.tool);
				}
			}
			const cat = classifyCallCategory(role, triggeredTools);
			byCategory[cat] += tokens;
		}
	} else {
		// v2 CLI drivers emit `budget.charged` + `agent.turn` + `quota.retry` per turn
		for (let i = 0; i < events.length; i++) {
			const e = events[i]!;
			if (e.type === "budget.charged") {
				const role: AgentRoleCategory = e.role ?? "worker";
				const tok = Number(e.data.tokens ?? 0);
				const inTok = Number(e.data.inputTokens ?? 0);
				const outTok = Number(e.data.outputTokens ?? 0);
				const crTok = Number(e.data.cachedTokens ?? 0);
				const cwTok = Number(e.data.cacheWriteTokens ?? 0);
				const rTok = Number(e.data.reasoningTokens ?? 0);
				if (e.data.cacheReadReported === true || e.data.cachedTokens !== undefined) cacheReadReported = true;
				if (e.data.cacheWriteReported === true || e.data.cacheWriteTokens !== undefined) cacheWriteReported = true;
				if (e.data.reasoningReported === true || e.data.reasoningTokens !== undefined) reasoningReported = true;
				input += inTok;
				output += outTok;
				cacheRead += crTok;
				cacheWrite += cwTok;
				reasoning += rTok;
				const effectiveInput = tok > 0 ? Math.max(inTok, tok - outTok) : Math.max(inTok, crTok + cwTok);
				peakInputPerCall = Math.max(peakInputPerCall, effectiveInput);
				estimatedUsd += Number(e.data.usd ?? 0);
				byRole[role] += tok;
				// Attribute to tools called by this agent right before this turn charge
				const recentTools: string[] = [];
				for (let j = i - 1; j >= 0; j--) {
					const prev = events[j]!;
					if (prev.agentId !== e.agentId) continue;
					if (prev.type === "budget.charged" || prev.type === "agent.turn") break;
					if (isToolCallEvent(prev) && typeof prev.data.tool === "string") recentTools.push(prev.data.tool);
				}
				const cat = classifyCallCategory(role, recentTools);
				byCategory[cat] += tok;
			} else if (e.type === "agent.turn") {
				llmWaitMs += Number(e.data.execMs ?? e.data.durationMs ?? 0);
				quotaWaitMs += Number(e.data.providerWaitMs ?? e.data.waitedMs ?? 0);
				if (e.data.status === "failed" || e.data.status === "rate_limited" || e.data.error) {
					modelErrors++;
				}
			}
		}
		// Add orphan `quota.retry` waits ONLY for agents that never emitted a closing `agent.turn` event
		// (when `agent.turn` fired, `providerWaitMs`/`waitedMs` already includes those retry backoffs).
		const agentsWithTurn = new Set(agentTurns.map((t) => t.agentId).filter((id): id is string => Boolean(id)));
		for (const e of events) {
			if (e.type === "quota.retry" && (!e.agentId || !agentsWithTurn.has(e.agentId))) {
				quotaWaitMs += Number(e.data.waitMs ?? 0);
			}
		}
	}

	const turnCacheHitRates: number[] = [];
	for (const e of events) {
		if (e.type === "agent.turn" && typeof e.data.cacheHitRate === "number" && Number.isFinite(e.data.cacheHitRate)) {
			turnCacheHitRates.push(e.data.cacheHitRate);
		}
	}
	const cacheHitRate = turnCacheHitRates.length
		? Math.round((turnCacheHitRates.reduce((s, r) => s + r, 0) / turnCacheHitRates.length) * 10000) / 10000
		: input + cacheRead > 0 && cacheRead > 0
			? Math.round((Math.min(cacheRead, input || cacheRead) / Math.max(input, cacheRead)) * 10000) / 10000
			: 0;

	const transcriptApiSteps = readTranscriptApiUsageSteps(join(dirname(spec.dbPath), "transcripts"));
	const kvCompaction = computeCliKvAndCompactionMetrics(events, transcriptApiSteps);
	const tokens: TokenBreakdown = {
		total: totalTokens,
		input,
		output,
		cacheRead,
		cacheWrite,
		cacheHitRate,
		reasoning,
		cacheReadReported,
		cacheWriteReported,
		reasoningReported,
		freshInput: kvCompaction.freshInput,
		cumulativeContextTokens: kvCompaction.cumulativeContextTokens,
		postCompactionCacheMissTokens: kvCompaction.postCompactionCacheMissTokens,
		peakInputPerCall,
		estimatedUsd: Math.round(estimatedUsd * 1e6) / 1e6,
		byRole,
		byCategory,
		coordinationTokenShare: totalTokens > 0 ? Math.round((byCategory.coordination / totalTokens) * 10000) / 10000 : 0,
	};

	// 4. Time & Compute Decomposition
	let toolExecMs = 0;
	let graderComputeMs = 0;
	let cpuSeconds = 0;
	let gpuSeconds = 0;

	const openToolStart = new Map<string, number>();
	for (const e of events) {
		if (isToolCallEvent(e)) {
			const key = `${e.agentId ?? ""}:${String(e.data.tool ?? "")}`;
			openToolStart.set(key, e.ts);
		} else if (isToolResultEvent(e)) {
			const key = `${e.agentId ?? ""}:${String(e.data.tool ?? "")}`;
			const dur =
				typeof e.data.durationMs === "number"
					? e.data.durationMs
					: openToolStart.has(key)
						? Math.max(0, e.ts - openToolStart.get(key)!)
						: 0;
			openToolStart.delete(key);
			const toolName = String(e.data.tool ?? "");
			if (VERIFICATION_TOOLS.has(toolName)) graderComputeMs += dur;
			else toolExecMs += dur;
			if (typeof e.data.cpuSeconds === "number") cpuSeconds += e.data.cpuSeconds;
			if (typeof e.data.gpuSeconds === "number") gpuSeconds += e.data.gpuSeconds;
		} else if (e.type === "job.finished") {
			const dur = Number(e.data.durationMs ?? 0);
			graderComputeMs += dur;
			if (typeof e.data.cpuSeconds === "number") cpuSeconds += e.data.cpuSeconds;
			else if (e.data.unit === "cpu_seconds") cpuSeconds += Number(e.data.units ?? 0);
			if (typeof e.data.gpuSeconds === "number") gpuSeconds += e.data.gpuSeconds;
			else if (e.data.unit === "gpu_minutes") gpuSeconds += Number(e.data.units ?? 0) * 60;
		}
	}

	// Per-agent separated execution vs provider-wait vs parked-wait timing breakdown (covers every role)
	const agentDocById = new Map(agentDocs.map((a) => [a.id, a]));
	const byAgentTiming: Record<string, { role: string; handle?: string; execMs: number; providerWaitMs: number; parkedWaitMs: number; turns: number }> = {};
	let sumTurnExecMs = 0;
	let sumTurnProviderWaitMs = 0;
	let sumTurnParkedWaitMs = 0;
	for (const e of agentTurns) {
		const id = e.agentId ?? "unknown";
		const doc = agentDocById.get(id);
		const cur = byAgentTiming[id] ?? {
			role: doc?.role ?? e.role ?? "worker",
			handle: doc?.handle,
			execMs: 0,
			providerWaitMs: 0,
			parkedWaitMs: 0,
			turns: 0,
		};
		const execMs = Number(e.data.execMs ?? e.data.durationMs ?? 0);
		const provMs = Number(e.data.providerWaitMs ?? e.data.waitedMs ?? 0);
		const parkMs = Number(e.data.parkedWaitMs ?? 0);
		cur.execMs += execMs;
		cur.providerWaitMs += provMs;
		cur.parkedWaitMs += parkMs;
		cur.turns += 1;
		byAgentTiming[id] = cur;
		sumTurnExecMs += execMs;
		sumTurnProviderWaitMs += provMs;
		sumTurnParkedWaitMs += parkMs;
	}
	const finishedEv = events.findLast((e) => e.type === "run.finished");
	const activeMs = typeof finishedEv?.data.activeMs === "number" ? finishedEv.data.activeMs : undefined;
	const workerComputeMs =
		typeof finishedEv?.data.workerComputeMs === "number"
			? finishedEv.data.workerComputeMs
			: sumTurnExecMs > 0
				? sumTurnExecMs
				: undefined;
	const providerWaitMs =
		typeof finishedEv?.data.providerWaitedMs === "number"
			? finishedEv.data.providerWaitedMs
			: typeof finishedEv?.data.waitedMs === "number"
				? finishedEv.data.waitedMs
				: sumTurnProviderWaitMs > 0
					? sumTurnProviderWaitMs
					: quotaWaitMs;
	const parkedWaitMs =
		typeof finishedEv?.data.parkedWaitedMs === "number"
			? finishedEv.data.parkedWaitedMs
			: sumTurnParkedWaitMs > 0
				? sumTurnParkedWaitMs
				: undefined;

	const time: TimeComputeBreakdown = {
		wallClockMs,
		llmWaitMs,
		quotaWaitMs,
		...(activeMs !== undefined ? { activeMs } : {}),
		...(workerComputeMs !== undefined ? { workerComputeMs } : {}),
		...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
		...(parkedWaitMs !== undefined ? { parkedWaitMs } : {}),
		...(Object.keys(byAgentTiming).length ? { byAgentTiming } : {}),
		toolExecMs,
		graderComputeMs,
		cpuSeconds: Math.round(cpuSeconds * 1000) / 1000,
		gpuSeconds: Math.round(gpuSeconds * 1000) / 1000,
		timeToFirstValidMs,
		timeToNominationMs: receipt.nominatedArtifactDir ? (receipt.nominatedAtWallMs ?? wallClockMs) : null,
	};

	// 5. Swarm Dynamics
	const agentIds = new Set<string>();
	const toolCallsByName: Record<string, number> = {};
	let toolCalls = 0;
	let toolErrors = 0;
	let messageCount = 0;
	let messageBytes = 0;
	let compactions = 0;
	let artifactReads = 0;
	let stallDetections = 0;
	let failoverCount = 0;
	let skillsLoaded = 0;
	let codemodeExecutions = 0;

	for (const e of events) {
		if (e.agentId) agentIds.add(e.agentId);
		if (isToolCallEvent(e)) {
			toolCalls++;
			const name = String(e.data.tool ?? "unknown");
			toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
			if (name === "post_board" || name === "board_publish" || name === "board_post" || name === "dm_send" || name === "message_peer" || name === "share_context") {
				messageCount++;
				messageBytes += Buffer.byteLength(JSON.stringify(e.data.args ?? ""));
			}
		} else if (isToolResultEvent(e) && e.data.isError) {
			toolErrors++;
		} else if (e.type === "message.sent" || e.type === "dm.sent") {
			messageCount++;
			messageBytes += Buffer.byteLength(String(e.data.body ?? e.data.text ?? ""));
		} else if (e.type === "context.compacted" || e.type === "agent.compacted") {
			compactions++;
		} else if (e.type === "context.read" || e.type === "context.artifact_read") {
			artifactReads++;
		} else if (e.type === "stall.detected" || e.type === "agent.stalled" || e.type === "review.stall") {
			stallDetections++;
		} else if (e.type === "provider.failover" || e.type === "agent.handoff") {
			failoverCount++;
		} else if (e.type === "skill.loaded") {
			skillsLoaded++;
		} else if (e.type === "codemode.executed") {
			codemodeExecutions++;
		}
	}

	const { avg: avgParallelism, peak: peakParallelism } = computeParallelism(events, endTs);
	const dynamics: SwarmDynamics = {
		swarmSize: spec.swarmSize,
		agentCount: agentIds.size,
		avgParallelism,
		peakParallelism,
		modelCalls: modelCalls.length > 0 ? modelCalls.length : agentTurns.length,
		modelErrors,
		toolCalls,
		toolErrors,
		toolErrorRate: toolCalls > 0 ? Math.round((toolErrors / toolCalls) * 10000) / 10000 : 0,
		toolCallsByName,
		messageCount,
		messageBytes,
		compactions,
		inferredSilentCompactions: kvCompaction.inferredSilentCompactions,
		artifactReads,
		stallDetections,
		failoverCount,
		skillsLoaded,
		codemodeExecutions,
	};

	// 6. Causal Loss Decomposition
	const rawNominationGap = higherIsBetter
		? bestOfflineScore - deliveredGrade.score
		: deliveredGrade.score - bestOfflineScore;
	const nominationLoss = Math.max(0, Math.round(rawNominationGap * 1e6) / 1e6);
	const discoveryLoss = higherIsBetter
		? Math.max(0, Math.round((1 - Math.min(1, bestOfflineScore)) * 1e6) / 1e6)
		: Math.max(0, bestOfflineScore);
	const postOptimumTokens =
		bestOfflinePass || (prepared.incumbentScore !== undefined && betterScore(bestOfflineScore, prepared.incumbentScore, higherIsBetter))
			? Math.max(0, totalTokens - bestAtTokens)
			: 0;
	const losses: LossDecomposition = {
		discoveryLoss,
		nominationLoss,
		falseCertificationRate:
			verifierAcceptedCount > 0 ? Math.round((verifierFalseAcceptCount / verifierAcceptedCount) * 10000) / 10000 : 0,
		postOptimumTokens,
		stoppingWasteShare: totalTokens > 0 ? Math.round((postOptimumTokens / totalTokens) * 10000) / 10000 : 0,
	};

	const anytime = computeAnytimeMetrics({
		frontier: anytimeFrontier,
		spec,
		prepared,
		higherIsBetter,
		deliveredScore: deliveredGrade.score,
		bestOfflineScore,
		totalTokens,
		wallClockMs,
		estimatedUsd: tokens.estimatedUsd,
	});
	const mechanisms = extractMechanismTelemetry({
		events,
		agentDocs,
		postDocs,
		dmDocs,
		receipt,
		spec,
		prepared,
		tokens,
		time,
		dynamics,
	});

	return {
		schemaVersion: 2,
		runId: receipt.runId,
		taskId: task.id,
		family: task.family,
		status: receipt.status,
		deliveredPass: deliveredGrade.passed,
		deliveredScore: deliveredGrade.score,
		bestOfflinePass,
		bestOfflineScore,
		autoNominated: receipt.autoNominated,
		...(receipt.partialFallback ? { partialFallback: true } : {}),
		nominatedSha256: receipt.nominatedSha256,
		...toScorecardFaultState(faults),
		losses,
		tokens,
		time,
		dynamics,
		anytimeFrontier,
		anytime,
		mechanisms,
		reproducibility: {
			harnessAdapter: adapterName,
			topology: spec.topology ?? spec.controlRung,
			controlRung: spec.controlRung,
			budgetMode: spec.budgetMode,
			budget: spec.budget,
			seed: prepared.seed,
			armOrderIndex,
			fixtureSha256: prepared.fixtureSha256,
			graderSha256: prepared.graderSha256,
			harnessGitSha: git.harnessGitSha,
			dirtyDiffSha: git.dirtyDiffSha,
			driverIds: receipt.driverIds ? [...receipt.driverIds] : driverIds,
			modelIds: receipt.modelIds ? [...receipt.modelIds] : modelIds,
		},
		customMetrics: (() => {
			const cm = { ...deliveredGrade.customMetrics };
			const totalCorpus = typeof cm.totalCorpusFiles === "number" ? cm.totalCorpusFiles : 0;
			if (totalCorpus > 0) {
				const seenCorpus = new Set<string>();
				const corpusRe = /corpus\/([A-Za-z0-9_./-]+\.(?:rst|txt|md))/g;
				for (const e of events) {
					if (e.type !== "driver.tool_call" && e.type !== "mcp.tool_call" && e.type !== "tool.call") continue;
					const blob = `${String(e.data.argsPreview ?? "")} ${JSON.stringify(e.data.args ?? "")}`;
					for (const m of blob.matchAll(corpusRe)) {
						if (m[1]) seenCorpus.add(m[1]);
					}
				}
				cm.uniqueCorpusFilesRead = seenCorpus.size;
				cm.corpusCoverage = round4(Math.min(1, seenCorpus.size / totalCorpus));
			}
			return cm;
		})(),
		gradeDetails: deliveredGrade.details,
	};
}
