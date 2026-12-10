import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type BoardPost,
	type BoardPushPolicy,
	type DecisionModelClient,
	type DecisionQuestion,
	type DriverKind,
	type EventBus,
	type FeedInterruptDelivery,
	getScoreAnswer,
	isPathBlocked,
	newId,
	type Store,
	type ToolResult,
	type WorkerHandle,
} from "@one-piece/core";
import {
	type AgentInterestProfile,
	type FeedToolProvider,
	PersonalizedFeedQueue,
	type PopFeedResult,
	postChannel,
	scorePostHeuristicFallback,
	tokenizeBoardText,
} from "@one-piece/module-reddit";
import { isBoardToolName, isQuickEphemeralReadTool } from "./push-ledger.ts";

const DEFAULT_MIN_GAP_MS = 60_000;
const DEFAULT_URGENT_MIN_GAP_MS = 15_000;
const DEFAULT_MAX_PUSHES_PER_TURN = 8;
const DEFAULT_MAX_ITEMS_PER_PUSH = 6;
const DEFAULT_MAX_BYTES_PER_PUSH = 2_400;
const DEFAULT_MIN_TOOLS_BEFORE_NUDGE = 5;
const ADAPTIVE_ARRIVAL_WINDOW_MS = 120_000;
const ADAPTIVE_FILL_SLOPE = 0.45;
const ADAPTIVE_MAX_BATCH_RATIO = 0.25;
const DEFAULT_QUEUE_THRESHOLD = 0.65;
const DEFAULT_URGENT_THRESHOLD = 1.55;
const DEFAULT_JEV_CHUNK_SIZE = 20;
const DEFAULT_MAX_CONCURRENT_JEV_CALLS = 4;
const DEFAULT_MAX_JEV_CANDIDATES_PER_POST = 20;
const DEFAULT_MAX_PENDING_JEV_CALLS = 16;
const DEFAULT_MAX_QUEUE_WAIT_MS = 15_000;
const DEFAULT_MAX_SEED_POSTS = 20;
const MAX_RECENT_FILES = 10;

const CHECKPOINT_RESUME_DRIVERS: ReadonlySet<DriverKind> = new Set<DriverKind>(["agy-acp", "grok-acp"]);

const JEV_RELEVANCE_RUBRIC: readonly string[] = [
	"0: Irrelevant to this agent's files, interfaces, or sub-goal (do not add to feed).",
	"1: Relevant context or related subsystem update (queue quietly in personal feed until batch read).",
	"2: Urgent blocker, breaking interface/contract change, counterexample, or direct duplicate-work warning for this agent (notify immediately).",
];

export type FeedNotifyTrigger = "urgent_drop" | "batch_size" | "mcp_piggyback" | "mention_urgent";
export type FeedDeliveryKind = "nudge" | "pop_push" | "piggyback_hint";

interface PendingFeedPayload {
	readonly deliveryKind: "nudge" | "pop_push";
	readonly trigger: FeedNotifyTrigger;
	readonly text: string;
	readonly bytes: number;
	readonly postIds: readonly string[];
	readonly localToolStreak: number;
}

interface PendingFeedHook extends PendingFeedPayload {
	readonly deliveryId: string;
}

interface TrackedFeedAgent {
	readonly agentId: string;
	handle: WorkerHandle;
	driverKind: DriverKind;
	supportsSteer: boolean;
	supportsResume: boolean;
	hookFile?: string;
	role: string;
	taskBrief: string;
	ownedPaths: string[];
	recentFiles: string[];
	seededOnSpawn: boolean;
	readonly inFlightTools: Map<string, { canPrune: boolean; wave: number }>;
	inFlightAnonymousCount: number;
	toolWave: number;
	sawResultInCurrentWave: boolean;
	consecutiveLocalTools: number;
	lastBoardTouchAtMs: number;
	inTurn: boolean;
	inOutputSchemaTurn: boolean;
	armedTrigger?: FeedNotifyTrigger;
	pendingHook?: PendingFeedHook;
	pendingCheckpoint?: PendingFeedPayload;
	checkpointDisabled: boolean;
}

/** Shared lifecycle contract implemented by both Arm B (`PushLedgerController`) and Arm C (`PushFeedController`). */
export interface BoardPushController {
	resolveClaudeHookFile(agentId: string, deniedReadPaths?: readonly string[]): string;
	registerAgent(params: {
		agentId: string;
		handle: WorkerHandle;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
		role?: string;
		taskBrief?: string;
		ownedPaths?: readonly string[];
	}): void;
	updateAgentDriver(params: {
		agentId: string;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
	}): void;
	onOuterTurnStart(agentId: string, opts?: { hasOutputSchema?: boolean; prompt?: string }): void;
	onOuterTurnEnd(agentId: string): void;
	unregisterAgent(agentId: string): void;
	markSeen(agentId: string, postIds: readonly string[]): void;
	appendMcpPiggyback(agentId: string, toolName: string, out: ToolResult): ToolResult;
	hasPendingCheckpoint(agentId: string): boolean;
	cancelPendingCheckpoint(agentId: string, opts?: { disableForAgent?: boolean }): void;
	commitCheckpointYield(agentId: string): { readonly text: string } | undefined;
	dispose(): void;
}

export interface PushFeedControllerOptions {
	readonly runId: string;
	readonly runDir: string;
	readonly bus: EventBus;
	readonly store: Store;
	readonly policy: BoardPushPolicy;
	readonly decisionClient?: DecisionModelClient;
	readonly isAgentParked: (agentId: string) => boolean;
	readonly resolveHandle?: (agentId: string) => string | undefined;
	/** Optional clock override for deterministic unit tests. */
	readonly now?: () => number;
}

function sanitizeFilename(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96) || "agent";
}

function safeUnlink(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Ignore ENOENT / cleanup races.
	}
}

function compactBrief(raw: string | undefined, maxChars = 220): string {
	if (!raw) return "";
	// Strip leading `Board pulse (...)` header lines if falling back to an assembled turn prompt.
	const stripped = raw.replace(/^\s*Board pulse\s*\([^\n]*\)\s*\n*/i, "");
	const cleaned = stripped.replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

const POST_ID_REGEX = /\b(post-[a-z0-9]+-[a-z0-9]+-[a-z0-9]+)\b/gi;

function extractMentionedPostIds(text: string | undefined): string[] {
	if (!text) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const m of text.matchAll(POST_ID_REGEX)) {
		const id = m[1];
		if (id && !seen.has(id)) {
			seen.add(id);
			out.push(id);
		}
	}
	return out;
}

function postTextSnapshot(post: BoardPost): string {
	return `${post.summary ?? ""}\n${post.body ?? ""}`.replace(/\s+/g, " ").trim();
}

/**
 * Cheap deterministic gate preventing typo/punctuation edits from triggering Jev calls or
 * heuristic fallback re-notifications. Returns true only when token content meaningfully changed.
 */
export function isSubstantiveTextChange(prevText: string | undefined, nextText: string): boolean {
	if (prevText === undefined) return true;
	const aNorm = prevText.replace(/\s+/g, " ").trim();
	const bNorm = nextText.replace(/\s+/g, " ").trim();
	if (aNorm === bNorm) return false;

	const aTokens = tokenizeBoardText(aNorm);
	const bTokens = tokenizeBoardText(bNorm);
	if (aTokens.length === 0 && bTokens.length === 0) return false;
	const aSet = new Set(aTokens);
	const bSet = new Set(bTokens);
	let intersection = 0;
	for (const t of aSet) {
		if (bSet.has(t)) intersection += 1;
	}
	const union = aSet.size + bSet.size - intersection;
	const diffTokens = union - intersection;
	const jaccardDistance = union > 0 ? diffTokens / union : 0;
	// Minor typo / punctuation tweak: < 8% unique token change AND <= 3 changed tokens.
	if (jaccardDistance < 0.08 && diffTokens <= 3 && Math.abs(bTokens.length - aTokens.length) <= 2) {
		return false;
	}
	return true;
}

class AsyncSemaphore {
	private active = 0;
	private readonly waiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }> = [];
	private readonly limit: number;
	private readonly maxQueueDepth: number;
	private readonly maxWaitMs: number;

	constructor(limit: number, opts: { maxQueueDepth?: number; maxWaitMs?: number } = {}) {
		this.limit = Math.max(1, Math.floor(limit));
		this.maxQueueDepth = Math.max(0, Math.floor(opts.maxQueueDepth ?? DEFAULT_MAX_PENDING_JEV_CALLS));
		this.maxWaitMs = Math.max(10, Math.floor(opts.maxWaitMs ?? DEFAULT_MAX_QUEUE_WAIT_MS));
	}

	async run<T>(fn: () => Promise<T>): Promise<{ value: T; queueWaitMs: number }> {
		const enqueuedAt = Date.now();
		if (this.active >= this.limit) {
			if (this.waiters.length >= this.maxQueueDepth) {
				throw new Error("jev_queue_overflow");
			}
			await new Promise<void>((resolve, reject) => {
				const waiter: { resolve: () => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> } = {
					resolve,
					reject,
				};
				waiter.timer = setTimeout(() => {
					const idx = this.waiters.indexOf(waiter);
					if (idx >= 0) this.waiters.splice(idx, 1);
					reject(new Error("jev_queue_timeout"));
				}, this.maxWaitMs);
				waiter.timer.unref?.();
				this.waiters.push(waiter);
			});
		}
		const queueWaitMs = Math.max(0, Date.now() - enqueuedAt);
		this.active += 1;
		try {
			const value = await fn();
			return { value, queueWaitMs };
		} finally {
			this.active -= 1;
			const next = this.waiters.shift();
			if (next) {
				if (next.timer) clearTimeout(next.timer);
				next.resolve();
			}
		}
	}
}

const FILE_PATH_REGEX = /(?:^|[\s"'`(=:])((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:py|ts|tsx|js|jsx|mjs|cjs|c|h|cc|cpp|rs|go|java|rb|lua|rst|md|json|ya?ml|toml|sh|sql|txt))\b/g;

export function extractPathsFromArgsPreview(argsPreview: string | undefined): string[] {
	if (!argsPreview) return [];
	const found: string[] = [];
	const seen = new Set<string>();
	const add = (raw: string) => {
		const cleaned = raw.trim().replace(/^\.\//, "");
		if (!cleaned || cleaned.length > 160 || cleaned.startsWith("http://") || cleaned.startsWith("https://")) return;
		if (seen.has(cleaned)) return;
		seen.add(cleaned);
		found.push(cleaned);
	};

	try {
		const parsed = JSON.parse(argsPreview) as Record<string, unknown>;
		for (const key of ["Path", "path", "file", "file_path", "target_file", "TargetFile", "directory", "dir"]) {
			if (typeof parsed[key] === "string") add(parsed[key]);
		}
		for (const key of ["paths", "files"]) {
			if (Array.isArray(parsed[key])) {
				for (const p of parsed[key] as unknown[]) {
					if (typeof p === "string") add(p);
				}
			}
		}
	} catch {
		// Partial or truncated JSON preview; fall through to regex extraction.
	}

	for (const m of argsPreview.matchAll(FILE_PATH_REGEX)) {
		if (m[1]) add(m[1]);
		if (found.length >= 4) break;
	}
	return found;
}

function formatPostForJev(
	post: BoardPost,
	opts: {
		store?: Store;
		resolveHandle?: (id: string) => string | undefined;
		updatedTag?: "edited" | "outdated";
	} = {},
): string {
	const who = post.authorHandle ?? opts.resolveHandle?.(post.authorAgentId) ?? post.authorAgentId;
	const chan = `#${postChannel(post)}`;
	const kind = post.kind ?? "update";
	const tagBanner =
		opts.updatedTag === "outdated"
			? `[POST MARKED OUTDATED/RETRACTED: ${post.outdatedReason ?? "superseded"}]\n`
			: opts.updatedTag === "edited"
				? "[POST EDITED — evaluate whether the updated content warrants notifying/re-surfacing to each agent]\n"
				: "";
	const parent = post.replyToId && opts.store ? opts.store.get("posts", post.replyToId) : undefined;
	const parentLine = parent
		? (() => {
				const pWho = parent.authorHandle ?? opts.resolveHandle?.(parent.authorAgentId) ?? parent.authorAgentId;
				const pSnippet = (parent.summary?.trim() ? parent.summary : parent.body).replace(/\s+/g, " ").trim().slice(0, 220);
				return `Replying to [${parent.id}] (@${pWho} · ${parent.kind ?? "update"}): ${pSnippet}\n`;
			})()
		: "";
	const summary = post.summary?.trim() ? `Title: ${post.summary.trim()}\n` : "";
	const body = post.body.replace(/\s+/g, " ").trim().slice(0, 1_100);
	const refs = post.references?.length ? ` | refs=${post.references.map((r) => r.postId).join(",")}` : "";
	return `${tagBanner}[${post.id}] ${chan} · ${kind} · by @${who}${refs}\n${parentLine}${summary}Body: ${body}`;
}

function formatProfileForJev(profile: AgentInterestProfile): string {
	const handle = profile.handle ? `@${profile.handle}` : profile.agentId;
	const owned = profile.ownedPaths.length ? ` | owned=[${profile.ownedPaths.slice(0, 6).join(", ")}]` : "";
	const recent = profile.recentFiles.length ? ` | recent_files=[${profile.recentFiles.slice(-6).join(", ")}]` : "";
	const sub = profile.subtreeId ? ` | subtree=${profile.subtreeId}` : "";
	const brief = profile.taskBrief ? ` | task="${profile.taskBrief}"` : "";
	return `- ${profile.agentId} (${handle} · role=${profile.role}${sub}${owned}${recent}${brief})`;
}

/**
 * Isolated Arm C (`jev-feed`) Personalized Feed Controller:
 * - Async 1-call-per-post Jev System-1 relevance router scoring all eligible active agents in parallel
 *   (with deterministic path/BM25 fallback when Jev is absent or unavailable).
 * - Optional 1-call spawn seeding over recent unseen global posts.
 * - Per-agent pop-on-read priority queue (`PersonalizedFeedQueue`) exposed via `board_feed()`.
 * - Importance- & queue-size-triggered Hybrid 4-path KV-safe notifications:
 *   - Urgent drops / `@mentions` -> compact direct pop-push (or nudge if `nudge_only`)
 *   - Batch threshold (`queue.length >= K` or `relevanceMass >= K`) -> tiny 1-line nudge pointing to `board_feed()`
 *   - Free MCP piggyback -> minimal 1-line counter (~15 tokens)
 */
export class PushFeedController implements BoardPushController, FeedToolProvider {
	readonly feed: PersonalizedFeedQueue;
	private readonly runId: string;
	private readonly runDir: string;
	private readonly bus: EventBus;
	private readonly store: Store;
	private readonly decisionClient?: DecisionModelClient;
	private readonly isAgentParked: (agentId: string) => boolean;
	private readonly resolveHandle?: (agentId: string) => string | undefined;
	private readonly nowFn: () => number;

	private readonly deliveryMode: FeedInterruptDelivery;
	/** Optional explicit fixed batch size override; when undefined, adaptive volume-scaled batching is used. */
	private readonly fixedBatchSize?: number;
	private readonly minToolsBeforeNudge: number;
	private readonly queueThreshold: number;
	private readonly urgentThreshold: number;
	private readonly minGapMs: number;
	private readonly urgentMinGapMs: number;
	private readonly maxPushesPerTurn: number;
	private readonly maxItemsPerPush: number;
	private readonly maxBytesPerPush: number;
	private readonly allowCheckpointResume: boolean;
	private readonly seedOnSpawn: boolean;
	private readonly jevChunkSize: number;
	private readonly maxJevCandidatesPerPost: number;
	private readonly jevSemaphore: AsyncSemaphore;

	private readonly agents = new Map<string, TrackedFeedAgent>();
	private readonly lastRoutedTextByPostId = new Map<string, string>();
	private readonly pendingAsyncWork = new Set<Promise<void>>();
	private readonly unsubBus: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private disposed = false;

	constructor(opts: PushFeedControllerOptions) {
		this.runId = opts.runId;
		this.runDir = resolve(opts.runDir);
		this.bus = opts.bus;
		this.store = opts.store;
		this.decisionClient = opts.decisionClient;
		this.isAgentParked = opts.isAgentParked;
		this.resolveHandle = opts.resolveHandle;
		this.nowFn = opts.now ?? (() => Date.now());

		this.deliveryMode = opts.policy.feedInterruptDelivery ?? "hybrid";
		this.fixedBatchSize =
			opts.policy.feedBatchSize !== undefined ? Math.max(1, Math.floor(opts.policy.feedBatchSize)) : undefined;
		this.minToolsBeforeNudge = Math.max(0, Math.floor(opts.policy.feedMinToolsBeforeNudge ?? DEFAULT_MIN_TOOLS_BEFORE_NUDGE));
		this.queueThreshold = Math.max(0, Math.min(2, opts.policy.feedQueueThreshold ?? DEFAULT_QUEUE_THRESHOLD));
		this.urgentThreshold = Math.max(
			this.queueThreshold,
			Math.min(2, opts.policy.feedUrgentThreshold ?? DEFAULT_URGENT_THRESHOLD),
		);
		this.minGapMs = Math.max(0, Math.floor(opts.policy.minGapMs ?? DEFAULT_MIN_GAP_MS));
		this.urgentMinGapMs = Math.min(this.minGapMs, DEFAULT_URGENT_MIN_GAP_MS);
		this.maxPushesPerTurn = Math.max(1, Math.floor(opts.policy.maxPushesPerTurn ?? DEFAULT_MAX_PUSHES_PER_TURN));
		this.maxItemsPerPush = Math.max(1, Math.floor(opts.policy.maxItemsPerPush ?? DEFAULT_MAX_ITEMS_PER_PUSH));
		this.maxBytesPerPush = Math.max(256, Math.floor(opts.policy.maxBytesPerPush ?? DEFAULT_MAX_BYTES_PER_PUSH));
		this.allowCheckpointResume = opts.policy.allowCheckpointResume !== false;
		this.seedOnSpawn = opts.policy.feedSeedOnSpawn !== false;
		this.jevChunkSize = Math.max(1, Math.min(64, Math.floor(opts.policy.feedJevChunkSize ?? DEFAULT_JEV_CHUNK_SIZE)));
		this.maxJevCandidatesPerPost = Math.max(
			this.jevChunkSize,
			Math.floor(opts.policy.feedMaxJevCandidatesPerPost ?? DEFAULT_MAX_JEV_CANDIDATES_PER_POST),
		);
		this.jevSemaphore = new AsyncSemaphore(opts.policy.feedMaxConcurrentJevCalls ?? DEFAULT_MAX_CONCURRENT_JEV_CALLS, {
			maxQueueDepth: opts.policy.feedMaxPendingJevCalls ?? DEFAULT_MAX_PENDING_JEV_CALLS,
			maxWaitMs: opts.policy.feedMaxQueueWaitMs ?? DEFAULT_MAX_QUEUE_WAIT_MS,
		});

		this.feed = new PersonalizedFeedQueue({
			runId: this.runId,
			store: this.store,
			maxQueuePerAgent: opts.policy.feedMaxQueuePerAgent,
			resolveHandle: opts.resolveHandle,
		});

		this.unsubBus = this.bus.on((ev) => {
			if (this.disposed || ev.runId !== this.runId) return;
			if (ev.type === "board.posted") {
				const postId = typeof ev.data.postId === "string" ? ev.data.postId : undefined;
				if (!postId) return;
				const post = this.store.get("posts", postId);
				if (!post) return;
				this.onPostPublished(post);
				return;
			}
			if (ev.type === "board.edited") {
				const postId = typeof ev.data.postId === "string" ? ev.data.postId : undefined;
				if (!postId) return;
				const post = this.store.get("posts", postId);
				if (!post) return;
				const actorAgentId =
					typeof ev.data.authorAgentId === "string" && ev.data.authorAgentId
						? ev.data.authorAgentId
						: ev.nodeId ?? post.authorAgentId;
				this.onPostEdited(post, {
					actorAgentId,
					outdated: ev.data.outdated === true || Boolean(post.outdated),
				});
				return;
			}
			if (ev.type === "driver.tool_call" && ev.nodeId) {
				this.onDriverToolCall(ev.nodeId, ev.data);
				return;
			}
			if (ev.type === "driver.tool_result" && ev.nodeId) {
				this.onDriverToolResult(ev.nodeId, ev.data);
				return;
			}
			if (ev.type === "mcp.tool_result" && ev.nodeId) {
				if (ev.data.peek === true) return;
				const seenAt = this.nowFn();
				if (Array.isArray(ev.data.returnedPostIds)) {
					const ids = (ev.data.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0);
					if (ids.length) this.feed.markSeen(ev.nodeId, ids, seenAt);
				}
				if (typeof ev.data.postId === "string" && ev.data.postId) {
					this.feed.markSeen(ev.nodeId, [ev.data.postId], seenAt);
				}
			}
		});

		const tickMs = Math.min(15_000, Math.max(1_000, Math.floor(Math.max(2_000, this.minGapMs) / 2)));
		this.timer = setInterval(() => this.tick(), tickMs);
		this.timer.unref?.();
	}

	/** Wait for any in-flight async Jev routing / spawn-seeding calls to settle (useful in deterministic tests). */
	async flushPendingRoutes(): Promise<void> {
		while (this.pendingAsyncWork.size > 0) {
			await Promise.allSettled([...this.pendingAsyncWork]);
		}
	}

	private trackAsync(promise: Promise<void>): void {
		this.pendingAsyncWork.add(promise);
		void promise.finally(() => {
			this.pendingAsyncWork.delete(promise);
		});
	}

	resolveClaudeHookFile(agentId: string, deniedReadPaths?: readonly string[]): string {
		let dir = join(this.runDir, "ledger-hooks");
		if (isPathBlocked(dir, deniedReadPaths)) {
			dir = join(tmpdir(), "one-piece-ledger-hooks", sanitizeFilename(this.runId));
		}
		mkdirSync(dir, { recursive: true });
		return join(dir, `${sanitizeFilename(agentId)}.json`);
	}

	registerAgent(params: {
		agentId: string;
		handle: WorkerHandle;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
		role?: string;
		taskBrief?: string;
		ownedPaths?: readonly string[];
	}): void {
		const now = this.nowFn();
		const rec = this.store.get("agents", params.agentId);
		this.agents.set(params.agentId, {
			agentId: params.agentId,
			handle: params.handle,
			driverKind: params.driverKind,
			supportsSteer: params.supportsSteer,
			supportsResume: params.supportsResume,
			hookFile: params.hookFile,
			role: params.role ?? rec?.role ?? "worker",
			taskBrief: compactBrief(params.taskBrief),
			ownedPaths: [...(params.ownedPaths ?? [])],
			recentFiles: [],
			seededOnSpawn: false,
			inFlightTools: new Map<string, { canPrune: boolean; wave: number }>(),
			inFlightAnonymousCount: 0,
			toolWave: 0,
			sawResultInCurrentWave: false,
			consecutiveLocalTools: 0,
			lastBoardTouchAtMs: now,
			inTurn: false,
			inOutputSchemaTurn: false,
			checkpointDisabled: false,
		});
	}

	updateAgentDriver(params: {
		agentId: string;
		driverKind: DriverKind;
		supportsSteer: boolean;
		supportsResume: boolean;
		hookFile?: string;
	}): void {
		const entry = this.agents.get(params.agentId);
		if (!entry) return;
		this.cleanupHookFiles(entry);
		entry.driverKind = params.driverKind;
		entry.supportsSteer = params.supportsSteer;
		entry.supportsResume = params.supportsResume;
		entry.hookFile = params.hookFile;
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		entry.armedTrigger = undefined;
		entry.pendingHook = undefined;
		entry.pendingCheckpoint = undefined;
		entry.checkpointDisabled = false;
	}

	onOuterTurnStart(agentId: string, opts: { hasOutputSchema?: boolean; prompt?: string } = {}): void {
		const entry = this.agents.get(agentId);
		this.feed.resetTurnNotifies(agentId);
		if (!entry) return;
		entry.inTurn = true;
		entry.inOutputSchemaTurn = Boolean(opts.hasOutputSchema);
		if (opts.prompt && !entry.taskBrief) {
			entry.taskBrief = compactBrief(opts.prompt);
		}
		// Mark any post IDs already embedded in the turn prompt / digest as seen before seeding.
		if (opts.prompt) {
			const embeddedIds = extractMentionedPostIds(opts.prompt).filter((pid) => Boolean(this.store.get("posts", pid)));
			if (embeddedIds.length) this.feed.markSeen(agentId, embeddedIds, this.nowFn());
		}
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		entry.armedTrigger = undefined;
		entry.pendingCheckpoint = undefined;
		entry.lastBoardTouchAtMs = this.nowFn();
		entry.consecutiveLocalTools = 0;

		// Seed a newly spawned agent once with recent unseen global posts.
		if (this.seedOnSpawn && !entry.seededOnSpawn) {
			entry.seededOnSpawn = true;
			this.trackAsync(this.seedNewAgentFeed(entry));
		}
	}

	onOuterTurnEnd(agentId: string): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		this.reconcileClaudeHookAck(entry);
		if (entry.pendingHook) {
			this.cleanupHookFiles(entry);
			entry.pendingHook = undefined;
		}
		entry.inTurn = false;
		entry.inOutputSchemaTurn = false;
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		entry.armedTrigger = undefined;
		entry.pendingCheckpoint = undefined;
	}

	unregisterAgent(agentId: string): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		this.reconcileClaudeHookAck(entry);
		this.cleanupHookFiles(entry);
		this.agents.delete(agentId);
	}

	markSeen(agentId: string, postIds: readonly string[]): void {
		this.feed.markSeen(agentId, postIds, this.nowFn());
	}

	/** Backing handler for the `board_feed` MCP tool. */
	readFeed(agentId: string, opts: { limit?: number; peek?: boolean } = {}): PopFeedResult | undefined {
		const now = this.nowFn();
		const entry = this.agents.get(agentId);
		if (entry) {
			this.reconcileClaudeHookAck(entry);
			if (entry.pendingHook) {
				this.cleanupHookFiles(entry);
				entry.pendingHook = undefined;
			}
			entry.consecutiveLocalTools = 0;
			entry.lastBoardTouchAtMs = now;
			entry.armedTrigger = undefined;
		}
		const res = this.feed.readFeed(agentId, { ...opts, now });
		if (!res || !res.postIds.length || opts.peek) return res;

		this.bus.emit(
			this.runId,
			"board.feed_popped",
			{
				agentId,
				postIds: [...res.postIds],
				remainingCount: res.remainingCount,
				via: "board_feed",
			},
			agentId,
		);
		for (const postId of res.postIds) {
			this.bus.emit(
				this.runId,
				"board.delivered",
				{ postId, recipientAgentId: agentId, via: "board_feed" },
				agentId,
			);
		}
		return res;
	}

	/**
	 * Free MCP piggyback: marks returned post IDs seen and appends ONLY a tiny 1-line
	 * unread counter (~15 tokens) when relevant items remain in the agent's personal feed.
	 */
	appendMcpPiggyback(agentId: string, toolName: string, out: ToolResult): ToolResult {
		const now = this.nowFn();
		const prevData = out.data && typeof out.data === "object" ? (out.data as Record<string, unknown>) : {};
		const isPeek = prevData.peek === true;
		if (!isPeek) {
			const prevReturned = Array.isArray(prevData.returnedPostIds)
				? (prevData.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
				: [];
			if (prevReturned.length) this.feed.markSeen(agentId, prevReturned, now);
			if (typeof prevData.postId === "string" && prevData.postId) {
				this.feed.markSeen(agentId, [prevData.postId], now);
			}
		}

		const entry = this.agents.get(agentId);
		if (entry) {
			this.reconcileClaudeHookAck(entry);
			if (entry.pendingHook) {
				this.cleanupHookFiles(entry);
				entry.pendingHook = undefined;
			}
			if (isBoardToolName(toolName)) {
				entry.consecutiveLocalTools = 0;
				entry.lastBoardTouchAtMs = now;
				entry.armedTrigger = undefined;
			}
		}

		// Don't echo a feed counter onto `board_feed` itself (it already reports remaining count).
		if (toolName === "board_feed") return out;

		const hint = this.feed.renderPiggybackHint(agentId);
		if (!hint) return out;

		const footer = `\n\n---\n${hint.text}`;
		const addedBytes = Buffer.byteLength(footer, "utf8");
		const prevNotifBytes =
			typeof prevData.notificationBytes === "number" && Number.isFinite(prevData.notificationBytes)
				? Math.max(0, prevData.notificationBytes)
				: 0;

		this.bus.emit(
			this.runId,
			"board.feed_notified",
			{
				recipientAgentId: agentId,
				via: "mcp_piggyback",
				deliveryKind: "piggyback_hint",
				trigger: "mcp_piggyback",
				postIds: [],
				queueRemaining: hint.count,
				bytes: addedBytes,
				localToolStreak: entry?.consecutiveLocalTools ?? 0,
			},
			agentId,
		);

		return {
			...out,
			text: `${out.text}${footer}`,
			data: {
				...prevData,
				notificationBytes: prevNotifBytes + addedBytes,
			},
		};
	}

	hasPendingCheckpoint(agentId: string): boolean {
		return Boolean(this.agents.get(agentId)?.pendingCheckpoint);
	}

	cancelPendingCheckpoint(agentId: string, opts: { disableForAgent?: boolean } = {}): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		entry.pendingCheckpoint = undefined;
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		if (opts.disableForAgent) {
			entry.checkpointDisabled = true;
		}
	}

	commitCheckpointYield(agentId: string): { readonly text: string } | undefined {
		const entry = this.agents.get(agentId);
		const pending = entry?.pendingCheckpoint;
		if (!entry || !pending) return undefined;
		entry.pendingCheckpoint = undefined;
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;

		const now = this.nowFn();
		if (pending.deliveryKind === "pop_push" && pending.postIds.length > 0) {
			this.feed.markSeen(agentId, pending.postIds, now);
		}
		this.feed.recordNotify(agentId, {
			isUrgent: pending.trigger === "urgent_drop" || pending.trigger === "mention_urgent",
			now,
		});
		entry.consecutiveLocalTools = 0;
		entry.lastBoardTouchAtMs = now;
		entry.armedTrigger = undefined;

		this.emitNotificationEvents(agentId, pending, "checkpoint_resume");
		return { text: pending.text };
	}

	/**
	 * Compute the required unread batch size before sending a non-urgent nudge to `agentId`.
	 * - Explicit `feedBatchSize` overrides adaptive sizing when provided.
	 * - Otherwise scales smoothly with recent arrival velocity (2-min sliding window):
	 *   quiet feed (1–2 arrivals) -> 1 post (easy to notify),
	 *   moderate feed (5–6 arrivals) -> 3 posts,
	 *   busy feed (16+ arrivals) -> up to 25% of inbox capacity (default 8 posts).
	 */
	computeBatchThreshold(agentId: string, now = this.nowFn()): number {
		if (this.fixedBatchSize !== undefined) return this.fixedBatchSize;
		const recent = this.feed.countRecentArrivals(agentId, now, ADAPTIVE_ARRIVAL_WINDOW_MS);
		const maxAdaptive = Math.max(2, Math.min(8, Math.ceil(this.feed.capacity * ADAPTIVE_MAX_BATCH_RATIO)));
		return Math.max(1, Math.min(maxAdaptive, Math.ceil(recent * ADAPTIVE_FILL_SLOPE)));
	}

	/** Periodic re-check for queued agents with NEW arrivals whose cooldown just expired. */
	tick(): void {
		if (this.disposed) return;
		const now = this.nowFn();
		for (const entry of this.agents.values()) {
			this.reconcileClaudeHookAck(entry);
			const st = this.feed.getState(entry.agentId);
			if (st.unreadArrivalsSinceLastNotify === 0) continue;
			const status = this.feed.peekStatus(entry.agentId);
			if (status.count === 0) continue;
			if (st.urgentArrivalsSinceLastNotify > 0 && status.urgentCount > 0) {
				this.maybeNotifyAgent(entry, "urgent_drop");
			} else {
				const required = this.computeBatchThreshold(entry.agentId, now);
				if (st.unreadArrivalsSinceLastNotify >= required && status.count >= required) {
					this.maybeNotifyAgent(entry, "batch_size");
				}
			}
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.timer);
		this.unsubBus();
		for (const entry of this.agents.values()) {
			this.cleanupHookFiles(entry);
		}
		this.agents.clear();
	}

	private buildProfile(entry: TrackedFeedAgent): AgentInterestProfile {
		const rec = this.store.get("agents", entry.agentId);
		return {
			agentId: entry.agentId,
			handle: rec?.handle ?? this.resolveHandle?.(entry.agentId),
			role: entry.role,
			subtreeId: rec?.subtreeId,
			boardChannel: rec?.boardChannel,
			taskBrief: entry.taskBrief,
			ownedPaths: entry.ownedPaths,
			recentFiles: entry.recentFiles,
		};
	}

	private onPostPublished(post: BoardPost): void {
		const now = this.nowFn();
		this.feed.recordPost(post, now);
		this.lastRoutedTextByPostId.set(post.id, postTextSnapshot(post));
		const seq = post.seq ?? 0;
		const allAgents = this.store.list("agents", { runId: this.runId });

		const directHandled = new Set<string>();
		let directEnqueued = 0;
		let directUrgent = 0;
		const replyTargetAuthor = post.replyToId ? this.store.get("posts", post.replyToId)?.authorAgentId : undefined;

		for (const entry of this.agents.values()) {
			if (entry.agentId === post.authorAgentId) continue;
			if (this.feed.hasSeen(entry.agentId, post.id)) continue;

			const isMention = Boolean(post.mentions?.includes(entry.agentId));
			// Only direct replies to the agent's OWN post bypass Jev as urgent (avoid busy-thread fanout spam).
			const isDirectReplyToOwnPost = Boolean(replyTargetAuthor && replyTargetAuthor === entry.agentId);
			if (isMention || isDirectReplyToOwnPost) {
				directHandled.add(entry.agentId);
				const added = this.feed.enqueue(entry.agentId, {
					postId: post.id,
					seq,
					relevanceScore: isMention ? 2.0 : 1.9,
					urgency: "urgent",
					reason: isMention ? "mention" : "thread_reply",
					enqueuedAtMs: now,
				});
				if (added) {
					directEnqueued += 1;
					directUrgent += 1;
					this.maybeNotifyAgent(entry, isMention ? "mention_urgent" : "urgent_drop");
				}
			}
		}

		if (directEnqueued > 0) {
			this.bus.emit(this.runId, "board.feed_routed", {
				postId: post.id,
				scorer: "direct_bypass",
				jevRequests: 0,
				evaluatedAgents: directHandled.size,
				enqueuedCount: directEnqueued,
				urgentCount: directUrgent,
				filteredCount: 0,
				latencyMs: 0,
				inputTokens: 0,
			});
		}

		// Collect all remaining active agents eligible to see this post who haven't seen/queued it.
		const candidates: AgentInterestProfile[] = [];
		for (const entry of this.agents.values()) {
			if (entry.agentId === post.authorAgentId || directHandled.has(entry.agentId)) continue;
			if (this.feed.hasSeen(entry.agentId, post.id) || this.feed.isQueued(entry.agentId, post.id)) continue;
			if (!this.feed.isPostVisibleToAgent(post, entry.agentId, allAgents)) continue;
			candidates.push(this.buildProfile(entry));
		}

		if (!candidates.length) return;
		this.trackAsync(this.routePostAsync(post, candidates));
	}

	private onPostEdited(post: BoardPost, opts: { actorAgentId: string; outdated: boolean }): void {
		const editEventTs = this.nowFn();
		if (opts.outdated) {
			// 1. Silently drop from any agent's unread queue so agents who haven't read it never see stale info.
			// 2. Route a retraction notice ONLY to active agents who ALREADY read/popped the debunked post.
			const priorReaders: AgentInterestProfile[] = [];
			for (const entry of this.agents.values()) {
				this.feed.pruneHidden(entry.agentId);
				if (entry.agentId === opts.actorAgentId) continue;
				if (this.feed.hasSeen(entry.agentId, post.id)) {
					priorReaders.push(this.buildProfile(entry));
				}
			}
			if (!priorReaders.length) return;
			this.trackAsync(this.routePostAsync(post, priorReaders, { updatedTag: "outdated", eventTs: editEventTs }));
			return;
		}

		// Deterministic substantive-edit gate: skip typo / punctuation tweaks even when Jev is unavailable!
		const nextText = postTextSnapshot(post);
		const prevText = this.lastRoutedTextByPostId.get(post.id);
		if (!isSubstantiveTextChange(prevText, nextText)) {
			return;
		}
		this.lastRoutedTextByPostId.set(post.id, nextText);

		// Non-outdated body/title edit: evaluate all active visible agents (including prior readers & previously filtered)
		// via Jev; only re-enqueue/unmarkSeen for agents where the updated content actually scores >= queueThreshold!
		const allAgents = this.store.list("agents", { runId: this.runId });
		const candidates: AgentInterestProfile[] = [];
		for (const entry of this.agents.values()) {
			if (entry.agentId === opts.actorAgentId) continue;
			if (!this.feed.isPostVisibleToAgent(post, entry.agentId, allAgents)) continue;
			candidates.push(this.buildProfile(entry));
		}
		if (!candidates.length) return;
		this.trackAsync(this.routePostAsync(post, candidates, { updatedTag: "edited", eventTs: editEventTs }));
	}

	private async routePostAsync(
		post: BoardPost,
		candidates: readonly AgentInterestProfile[],
		routeOpts: { updatedTag?: "edited" | "outdated"; eventTs?: number } = {},
	): Promise<void> {
		if (this.disposed) return;
		const startedAt = Date.now();
		const seq = post.seq ?? 0;
		const now = routeOpts.eventTs ?? this.nowFn();
		const updatedTag = routeOpts.updatedTag;
		let totalInputTokens = 0;
		let maxQueueWaitMs = 0;
		let jevRequests = 0;
		let jevChunksOk = 0;
		let fallbackChunks = 0;
		const scoresByAgent = new Map<string, { score: number; via: "jev" | "heuristic_fallback" }>();

		const scoreProfileHeuristic = (profile: AgentInterestProfile): number => {
			const st = this.feed.getState(profile.agentId);
			let score = scorePostHeuristicFallback(post, profile, { participatedThreads: st.participatedThreadIds });
			if (updatedTag === "outdated") {
				score = Math.max(this.queueThreshold, score >= 0.8 ? Math.max(score, this.urgentThreshold) : score + 0.65);
			}
			return Math.min(2, score);
		};

		const scoreChunkHeuristic = (chunk: readonly AgentInterestProfile[]) => {
			fallbackChunks += 1;
			for (const profile of chunk) {
				scoresByAgent.set(profile.agentId, {
					score: scoreProfileHeuristic(profile),
					via: "heuristic_fallback",
				});
			}
		};

		// Heuristic top-K pre-filter for large swarms (N > maxJevCandidatesPerPost):
		// prevents O(N * P) Jev call explosions while still sending planners + highest-affinity workers to Jev!
		let jevCandidates: readonly AgentInterestProfile[] = candidates;
		let preFilteredCount = 0;
		if (this.decisionClient && candidates.length > this.maxJevCandidatesPerPost) {
			const ranked = candidates
				.map((profile) => ({
					profile,
					hScore: scoreProfileHeuristic(profile),
					isPlanner: profile.role === "planner" || profile.role === "root" ? 1 : 0,
				}))
				.sort((a, b) => {
					if (Math.abs(b.hScore - a.hScore) > 1e-6) return b.hScore - a.hScore;
					return b.isPlanner - a.isPlanner;
				});
			jevCandidates = ranked.slice(0, this.maxJevCandidatesPerPost).map((r) => r.profile);
			preFilteredCount = ranked.length - jevCandidates.length;
		}

		const chunks: AgentInterestProfile[][] = [];
		for (let i = 0; i < jevCandidates.length; i += this.jevChunkSize) {
			chunks.push(jevCandidates.slice(i, i + this.jevChunkSize));
		}

		if (this.decisionClient) {
			const postBlock = formatPostForJev(post, {
				store: this.store,
				resolveHandle: this.resolveHandle,
				updatedTag,
			});
			const headerLabel =
				updatedTag === "outdated"
					? "RETRACTION / OUTDATED NOTICE FOR PREVIOUSLY READ POST:"
					: updatedTag === "edited"
						? "EDITED SWARM BOARD POST:"
						: "NEW SWARM BOARD POST:";
			await Promise.all(
				chunks.map(async (chunk) => {
					try {
						const { value: resp, queueWaitMs } = await this.jevSemaphore.run(async () => {
							if (this.disposed) return undefined;
							const state = [
								headerLabel,
								postBlock,
								"",
								"ACTIVE CANDIDATE AGENTS:",
								...chunk.map((p) => formatProfileForJev(p)),
							].join("\n");
							const questions: Record<string, DecisionQuestion> = {};
							chunk.forEach((profile, idx) => {
								const label = profile.handle ? `@${profile.handle} (${profile.agentId})` : profile.agentId;
								questions[`a${idx}`] = {
									type: "score",
									instructions:
										updatedTag === "outdated"
											? `Agent ${label} ALREADY READ this post before it was marked OUTDATED/RETRACTED. How important is it to alert ${label} so they don't keep building on the retracted claim?`
											: updatedTag === "edited"
												? `This post was EDITED. How relevant and urgent is the updated content to agent ${label}'s active task, owned/recent files, or dependencies (0 if minor/irrelevant)?`
												: `How relevant and urgent is the NEW SWARM BOARD POST to agent ${label}'s active task, owned/recent files, or dependencies?`,
									criteria: JEV_RELEVANCE_RUBRIC,
								};
							});
							jevRequests += 1;
							return await this.decisionClient!.decide({ state, questions });
						});
						if (queueWaitMs > maxQueueWaitMs) maxQueueWaitMs = queueWaitMs;
						if (!resp || this.disposed) return;
						totalInputTokens += resp.inputTokens;
						jevChunksOk += 1;
						chunk.forEach((profile, idx) => {
							const ans = getScoreAnswer(resp.answers, `a${idx}`);
							if (ans) {
								scoresByAgent.set(profile.agentId, { score: ans.score, via: "jev" });
							} else {
								scoresByAgent.set(profile.agentId, {
									score: scoreProfileHeuristic(profile),
									via: "heuristic_fallback",
								});
							}
						});
					} catch {
						// Per-chunk fallback on Jev error, semaphore queue overflow, or queue wait timeout.
						scoreChunkHeuristic(chunk);
					}
				}),
			);
		} else {
			for (const chunk of chunks) scoreChunkHeuristic(chunk);
		}

		if (this.disposed) return;

		const scorer: "jev" | "mixed" | "heuristic_fallback" =
			jevChunksOk > 0 && fallbackChunks === 0
				? "jev"
				: jevChunksOk > 0 && fallbackChunks > 0
					? "mixed"
					: "heuristic_fallback";

		let enqueuedCount = 0;
		let urgentCount = 0;
		let filteredCount = preFilteredCount;
		const notifyList: Array<{ entry: TrackedFeedAgent; urgent: boolean }> = [];

		for (const profile of jevCandidates) {
			const res = scoresByAgent.get(profile.agentId);
			const score = res?.score ?? 0;
			const via = res?.via ?? "heuristic_fallback";
			if (score < this.queueThreshold) {
				filteredCount += 1;
				continue;
			}
			const isUrgent = score >= this.urgentThreshold;
			const reason =
				via === "jev"
					? isUrgent
						? "jev_urgent"
						: "jev_relevant"
					: isUrgent
						? "heuristic_urgent"
						: "heuristic_relevant";
			const queueItem = {
				postId: post.id,
				seq,
				relevanceScore: score,
				urgency: (isUrgent ? "urgent" : "normal") as "urgent" | "normal",
				reason: reason as "jev_urgent" | "jev_relevant" | "heuristic_urgent" | "heuristic_relevant",
				enqueuedAtMs: now,
				...(updatedTag ? { updatedTag } : {}),
			};
			const added = updatedTag
				? this.feed.requeueUpdated(profile.agentId, queueItem, { ifSeenBeforeMs: now })
				: this.feed.enqueue(profile.agentId, queueItem);
			if (added) {
				enqueuedCount += 1;
				if (isUrgent) urgentCount += 1;
				const entry = this.agents.get(profile.agentId);
				if (entry) notifyList.push({ entry, urgent: isUrgent });
			}
		}

		this.bus.emit(this.runId, "board.feed_routed", {
			postId: post.id,
			scorer,
			jevRequests,
			evaluatedAgents: candidates.length,
			enqueuedCount,
			urgentCount,
			filteredCount,
			latencyMs: Math.max(0, Date.now() - startedAt),
			queueWaitMs: maxQueueWaitMs,
			inputTokens: totalInputTokens,
		});

		for (const { entry, urgent } of notifyList) {
			this.maybeNotifyAgent(entry, urgent ? "urgent_drop" : "batch_size");
		}
	}

	/**
	 * Seed a newly spawned agent's feed with 1 Jev call over recent unseen visible global posts.
	 */
	private async seedNewAgentFeed(entry: TrackedFeedAgent): Promise<void> {
		if (this.disposed) return;
		const allPosts = this.store.listBoardPosts
			? this.store.listBoardPosts(this.runId)
			: this.store.list("posts", { runId: this.runId });
		const allAgents = this.store.list("agents", { runId: this.runId });
		const unseen = allPosts
			.filter(
				(p) =>
					!this.feed.hasSeen(entry.agentId, p.id) &&
					!this.feed.isQueued(entry.agentId, p.id) &&
					this.feed.isPostVisibleToAgent(p, entry.agentId, allAgents),
			)
			.sort((a, b) => (b.seq ?? 0) - (a.seq ?? 0))
			.slice(0, DEFAULT_MAX_SEED_POSTS);

		if (!unseen.length) return;
		const profile = this.buildProfile(entry);
		const startedAt = Date.now();
		let scorer: "jev" | "mixed" | "heuristic_fallback" = this.decisionClient ? "jev" : "heuristic_fallback";
		let inputTokens = 0;
		let queueWaitMs = 0;
		let jevRequests = 0;
		const scoresByPost = new Map<string, { score: number; via: "jev" | "heuristic_fallback" }>();
		const stForFallback = this.feed.getState(entry.agentId);

		if (this.decisionClient) {
			try {
				const { value: resp, queueWaitMs: waitMs } = await this.jevSemaphore.run(async () => {
					if (this.disposed) return undefined;
					const state = [
						"NEWLY SPAWNED AGENT PROFILE:",
						formatProfileForJev(profile),
						"",
						"RECENT UNSEEN SWARM BOARD POSTS:",
						...unseen.map((p) => formatPostForJev(p, { store: this.store, resolveHandle: this.resolveHandle })),
					].join("\n");
					const questions: Record<string, DecisionQuestion> = {};
					unseen.forEach((p, idx) => {
						questions[`p${idx}`] = {
							type: "score",
							instructions: `How relevant and urgent is post [${p.id}] to this newly spawned agent's task and files?`,
							criteria: JEV_RELEVANCE_RUBRIC,
						};
					});
					jevRequests = 1;
					return await this.decisionClient!.decide({ state, questions });
				});
				queueWaitMs = waitMs;
				if (resp && !this.disposed) {
					inputTokens = resp.inputTokens;
					let anyFallback = false;
					unseen.forEach((p, idx) => {
						const ans = getScoreAnswer(resp.answers, `p${idx}`);
						if (ans) {
							scoresByPost.set(p.id, { score: ans.score, via: "jev" });
						} else {
							anyFallback = true;
							scoresByPost.set(p.id, {
								score: scorePostHeuristicFallback(p, profile, { participatedThreads: stForFallback.participatedThreadIds }),
								via: "heuristic_fallback",
							});
						}
					});
					if (anyFallback) scorer = "mixed";
				}
			} catch {
				scorer = "heuristic_fallback";
				scoresByPost.clear();
			}
		}

		if (this.disposed || !this.agents.has(entry.agentId)) return;

		if (scorer === "heuristic_fallback") {
			for (const p of unseen) {
				scoresByPost.set(p.id, {
					score: scorePostHeuristicFallback(p, profile, { participatedThreads: stForFallback.participatedThreadIds }),
					via: "heuristic_fallback",
				});
			}
		}

		const now = this.nowFn();
		let enqueued = 0;
		let urgent = 0;
		let filtered = 0;
		for (const p of unseen) {
			if (this.feed.hasSeen(entry.agentId, p.id)) continue;
			const scored = scoresByPost.get(p.id);
			const score = scored?.score ?? 0;
			const via = scored?.via ?? "heuristic_fallback";
			if (score < this.queueThreshold) {
				filtered += 1;
				continue;
			}
			const isUrgent = score >= this.urgentThreshold;
			const reason =
				via === "jev"
					? isUrgent
						? "jev_urgent"
						: "jev_relevant"
					: isUrgent
						? "heuristic_urgent"
						: "heuristic_relevant";
			if (
				this.feed.enqueue(entry.agentId, {
					postId: p.id,
					seq: p.seq ?? 0,
					relevanceScore: score,
					urgency: isUrgent ? "urgent" : "normal",
					reason,
					enqueuedAtMs: now,
				})
			) {
				enqueued += 1;
				if (isUrgent) urgent += 1;
			}
		}

		if (unseen.length > 0) {
			this.bus.emit(
				this.runId,
				"board.feed_routed",
				{
					postId: `spawn_seed:${entry.agentId}`,
					scorer,
					jevRequests,
					isSpawnSeed: true,
					evaluatedAgents: 1,
					enqueuedCount: enqueued,
					urgentCount: urgent,
					filteredCount: filtered,
					latencyMs: Math.max(0, Date.now() - startedAt),
					queueWaitMs,
					inputTokens,
				},
				entry.agentId,
			);
		}

		if (enqueued > 0) {
			const current = this.agents.get(entry.agentId);
			if (current) this.maybeNotifyAgent(current, urgent > 0 ? "urgent_drop" : "batch_size");
		}
	}

	private inFlightCount(entry: TrackedFeedAgent): number {
		return entry.inFlightTools.size + entry.inFlightAnonymousCount;
	}

	private onDriverToolCall(agentId: string, data: Record<string, unknown>): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		const tool = typeof data.tool === "string" ? data.tool : "";
		const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
		const isMcp = data.isMcp === true;

		// Strict allowlist cleanup: once the model advances to a new wave after a tool_result,
		// prune ONLY unmatched fast read-only local tools (read_file, grep, glob, ...) from earlier waves.
		// Shell commands, subagents, web fetches, MCP tools, and edits are NEVER pruned early.
		if (entry.sawResultInCurrentWave) {
			entry.toolWave += 1;
			entry.sawResultInCurrentWave = false;
			for (const [oldId, meta] of [...entry.inFlightTools.entries()]) {
				if (meta.canPrune && meta.wave < entry.toolWave) {
					entry.inFlightTools.delete(oldId);
				}
			}
		}

		if (callId) {
			entry.inFlightTools.set(callId, { canPrune: !isMcp && isQuickEphemeralReadTool(tool), wave: entry.toolWave });
		} else {
			entry.inFlightAnonymousCount += 1;
		}

		// Keep agent's live file interest profile up-to-date from local tool arguments.
		if (!isMcp && typeof data.argsPreview === "string") {
			const paths = extractPathsFromArgsPreview(data.argsPreview);
			for (const p of paths) {
				const existingIdx = entry.recentFiles.indexOf(p);
				if (existingIdx >= 0) entry.recentFiles.splice(existingIdx, 1);
				entry.recentFiles.push(p);
				if (entry.recentFiles.length > MAX_RECENT_FILES) {
					entry.recentFiles.shift();
				}
			}
		}

		if (isBoardToolName(tool)) {
			entry.consecutiveLocalTools = 0;
			entry.lastBoardTouchAtMs = this.nowFn();
			entry.armedTrigger = undefined;
		} else if (!isMcp && !this.isAgentParked(agentId)) {
			entry.consecutiveLocalTools += 1;
		}
	}

	private onDriverToolResult(agentId: string, data: Record<string, unknown>): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
		if (callId) entry.inFlightTools.delete(callId);
		else if (entry.inFlightAnonymousCount > 0) entry.inFlightAnonymousCount -= 1;
		entry.sawResultInCurrentWave = true;

		this.reconcileClaudeHookAck(entry);

		if (entry.armedTrigger) {
			const trig = entry.armedTrigger;
			this.maybeNotifyAgent(entry, trig);
			return;
		}
		// If a non-urgent batch was waiting for `minToolsBeforeNudge` to be reached, re-check now.
		const st = this.feed.getState(agentId);
		if (st.unreadArrivalsSinceLastNotify > 0 && entry.consecutiveLocalTools >= this.minToolsBeforeNudge) {
			this.maybeNotifyAgent(entry, "batch_size");
		}
	}

	private maybeNotifyAgent(entry: TrackedFeedAgent, trigger: FeedNotifyTrigger): void {
		if (this.disposed) return;
		if (!entry.inTurn || entry.inOutputSchemaTurn) return;
		if (this.isAgentParked(entry.agentId)) return;
		if (entry.pendingCheckpoint || entry.pendingHook) return;

		const st = this.feed.getState(entry.agentId);
		if (st.notifiesThisTurn >= this.maxPushesPerTurn) return;

		const status = this.feed.peekStatus(entry.agentId);
		if (status.count === 0) {
			entry.armedTrigger = undefined;
			return;
		}

		// Arrival-delta + adaptive batch + min-tools rule:
		// - Urgent drops / @mentions fire immediately (subject only to urgent cooldown).
		// - Non-urgent batches wait until BOTH:
		//   1. `consecutiveLocalTools >= minToolsBeforeNudge` (keeps worker in flow at turn start / after board check), AND
		//   2. `unreadArrivalsSinceLastNotify >= requiredBatch` (adaptive: 1 when quiet -> up to 25% of inbox when busy).
		const now = this.nowFn();
		const hasNewUrgent =
			trigger === "mention_urgent" ||
			(st.urgentArrivalsSinceLastNotify > 0 && status.urgentCount > 0);
		const requiredBatch = this.computeBatchThreshold(entry.agentId, now);
		const batchReady =
			entry.consecutiveLocalTools >= this.minToolsBeforeNudge &&
			st.unreadArrivalsSinceLastNotify >= requiredBatch &&
			status.count >= requiredBatch;
		if (!hasNewUrgent && !batchReady) return;

		const isUrgent = hasNewUrgent;
		if (trigger === "mention_urgent") {
			// Explicit @mentions always deliver immediately.
		} else if (isUrgent) {
			if (st.lastUrgentNotifyAtMs > 0 && now - st.lastUrgentNotifyAtMs < this.urgentMinGapMs) return;
		} else {
			if (st.lastNotifyAtMs > 0 && now - st.lastNotifyAtMs < this.minGapMs) return;
		}

		const effectiveTrigger: FeedNotifyTrigger =
			trigger === "mention_urgent" ? "mention_urgent" : isUrgent ? "urgent_drop" : "batch_size";
		const shouldPopPush =
			this.deliveryMode === "pop_push" || (this.deliveryMode === "hybrid" && isUrgent);

		this.dispatchLiveNotification(entry, effectiveTrigger, shouldPopPush, now);
	}

	private buildLivePayload(
		entry: TrackedFeedAgent,
		trigger: FeedNotifyTrigger,
		shouldPopPush: boolean,
		commitImmediately: boolean,
	): PendingFeedPayload | undefined {
		const isUrgent = trigger === "mention_urgent" || trigger === "urgent_drop";
		if (shouldPopPush) {
			const popped = this.feed.pop(entry.agentId, {
				limit: this.deliveryMode === "hybrid" && isUrgent ? Math.min(3, this.maxItemsPerPush) : this.maxItemsPerPush,
				maxBytes: this.maxBytesPerPush,
				peek: !commitImmediately,
				urgentOnly: this.deliveryMode === "hybrid" && isUrgent,
				now: this.nowFn(),
			});
			if (!popped) return undefined;
			return {
				deliveryKind: "pop_push",
				trigger,
				text: popped.text,
				bytes: popped.bytes,
				postIds: popped.postIds,
				localToolStreak: entry.consecutiveLocalTools,
			};
		}

		const nudge = this.feed.renderNudge(entry.agentId);
		if (!nudge) return undefined;
		return {
			deliveryKind: "nudge",
			trigger,
			text: nudge.text,
			bytes: nudge.bytes,
			postIds: [],
			localToolStreak: entry.consecutiveLocalTools,
		};
	}

	private dispatchLiveNotification(
		entry: TrackedFeedAgent,
		trigger: FeedNotifyTrigger,
		shouldPopPush: boolean,
		now: number,
	): void {
		const isUrgent = trigger === "mention_urgent" || trigger === "urgent_drop";

		// Path 2a: Native mid-turn steer (`codex-app-server`, `pi-in-process`)
		if (entry.supportsSteer && entry.handle.steer) {
			const payload = this.buildLivePayload(entry, trigger, shouldPopPush, true);
			if (!payload) {
				entry.armedTrigger = undefined;
				return;
			}
			this.feed.recordNotify(entry.agentId, { isUrgent, now });
			entry.consecutiveLocalTools = 0;
			entry.lastBoardTouchAtMs = now;
			entry.armedTrigger = undefined;
			this.emitNotificationEvents(entry.agentId, payload, "native_steer");
			void entry.handle.steer(payload.text).catch(() => {});
			return;
		}

		// Path 2b: Claude `sh`-guarded PostToolUse hook (`claude-cli`)
		if (entry.driverKind === "claude-cli" && entry.hookFile) {
			const payload = this.buildLivePayload(entry, trigger, shouldPopPush, false);
			if (!payload) {
				entry.armedTrigger = undefined;
				return;
			}
			const deliveryId = newId("feed");
			try {
				const tmpPath = `${entry.hookFile}.tmp.${process.pid}.${now}`;
				writeFileSync(tmpPath, JSON.stringify({ deliveryId, text: payload.text }), "utf8");
				renameSync(tmpPath, entry.hookFile);
				entry.pendingHook = { ...payload, deliveryId };
				entry.armedTrigger = undefined;
			} catch {
				// Best-effort atomic drop-file write; never disrupt worker execution.
			}
			return;
		}

		// Path 2c: Safe post-tool_result ACP checkpoint-resume (`agy-acp`, `grok-acp` only)
		if (
			this.allowCheckpointResume &&
			!entry.checkpointDisabled &&
			CHECKPOINT_RESUME_DRIVERS.has(entry.driverKind) &&
			entry.supportsResume &&
			entry.handle.interrupt &&
			entry.handle.session.sessionId
		) {
			if (this.inFlightCount(entry) > 0) {
				entry.armedTrigger = trigger;
				return;
			}
			const payload = this.buildLivePayload(entry, trigger, shouldPopPush, false);
			if (!payload) {
				entry.armedTrigger = undefined;
				return;
			}
			entry.pendingCheckpoint = payload;
			entry.armedTrigger = undefined;
			void entry.handle.interrupt().catch(() => {
				this.cancelPendingCheckpoint(entry.agentId, { disableForAgent: true });
			});
		}
	}

	private reconcileClaudeHookAck(entry: TrackedFeedAgent): void {
		const pending = entry.pendingHook;
		if (!pending || !entry.hookFile) return;
		const ackPath = `${entry.hookFile}.ack`;
		if (!existsSync(ackPath)) return;
		try {
			const ackId = readFileSync(ackPath, "utf8").trim();
			if (ackId !== pending.deliveryId) return;
			safeUnlink(ackPath);
		} catch {
			return;
		}
		entry.pendingHook = undefined;
		const now = this.nowFn();
		if (pending.deliveryKind === "pop_push" && pending.postIds.length > 0) {
			this.feed.markSeen(entry.agentId, pending.postIds, now);
		}
		this.feed.recordNotify(entry.agentId, {
			isUrgent: pending.trigger === "urgent_drop" || pending.trigger === "mention_urgent",
			now,
		});
		entry.consecutiveLocalTools = 0;
		entry.lastBoardTouchAtMs = now;
		entry.armedTrigger = undefined;
		this.emitNotificationEvents(entry.agentId, pending, "claude_hook");
	}

	private cleanupHookFiles(entry: TrackedFeedAgent): void {
		if (!entry.hookFile) return;
		safeUnlink(entry.hookFile);
		safeUnlink(`${entry.hookFile}.ack`);
	}

	private emitNotificationEvents(
		agentId: string,
		payload: PendingFeedPayload,
		via: "native_steer" | "claude_hook" | "checkpoint_resume",
	): void {
		const remaining = this.feed.peekStatus(agentId).count;
		this.bus.emit(
			this.runId,
			"board.feed_notified",
			{
				recipientAgentId: agentId,
				via,
				deliveryKind: payload.deliveryKind,
				trigger: payload.trigger,
				postIds: [...payload.postIds],
				queueRemaining: remaining,
				bytes: payload.bytes,
				localToolStreak: payload.localToolStreak,
			},
			agentId,
		);
		if (payload.deliveryKind === "pop_push" && payload.postIds.length > 0) {
			this.bus.emit(
				this.runId,
				"board.feed_popped",
				{
					agentId,
					postIds: [...payload.postIds],
					remainingCount: remaining,
					via: "pop_push",
				},
				agentId,
			);
			for (const postId of payload.postIds) {
				this.bus.emit(
					this.runId,
					"board.delivered",
					{ postId, recipientAgentId: agentId, via: "push_feed_push" },
					agentId,
				);
			}
		}
	}
}
