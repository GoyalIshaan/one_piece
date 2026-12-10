import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	type BoardPushPolicy,
	type DriverKind,
	type EventBus,
	isPathBlocked,
	newId,
	type Store,
	type ToolResult,
	type WorkerHandle,
} from "@one-piece/core";
import { BoardNotificationLedger, type LedgerDelta } from "@one-piece/module-reddit";

const DEFAULT_INTERVAL_MS = 120_000;
const DEFAULT_TOOL_STREAK_THRESHOLD = 20;
const DEFAULT_MIN_GAP_MS = 45_000;
const DEFAULT_MAX_PUSHES_PER_TURN = 12;
const DEFAULT_MAX_ITEMS_PER_PUSH = 8;
const DEFAULT_MAX_BYTES_PER_PUSH = 2_400;

const CHECKPOINT_RESUME_DRIVERS: ReadonlySet<DriverKind> = new Set<DriverKind>(["agy-acp", "grok-acp"]);

const BOARD_TOOL_NAMES = new Set([
	"board_post",
	"board_publish",
	"post_board",
	"board_edit",
	"board_react",
	"board_search",
	"read_board",
	"search_board",
	"board_visit",
	"read_board_post",
	"board_wait",
	"board_feed",
]);

export type LedgerPushTrigger = "interval" | "tool_streak" | "mcp_piggyback" | "mention_urgent";

interface PendingHookDelivery {
	readonly deliveryId: string;
	readonly delta: LedgerDelta;
	readonly trigger: LedgerPushTrigger;
	readonly localToolStreak: number;
}

interface PendingCheckpointDelivery {
	readonly delta: LedgerDelta;
	readonly trigger: LedgerPushTrigger;
	readonly localToolStreak: number;
}

interface TrackedPushAgent {
	readonly agentId: string;
	handle: WorkerHandle;
	driverKind: DriverKind;
	supportsSteer: boolean;
	supportsResume: boolean;
	hookFile?: string;
	readonly inFlightTools: Map<string, { canPrune: boolean; wave: number }>;
	inFlightAnonymousCount: number;
	toolWave: number;
	sawResultInCurrentWave: boolean;
	consecutiveLocalTools: number;
	lastBoardTouchAtMs: number;
	inTurn: boolean;
	inOutputSchemaTurn: boolean;
	armedTrigger?: LedgerPushTrigger;
	pendingHook?: PendingHookDelivery;
	pendingCheckpoint?: PendingCheckpointDelivery;
	checkpointDisabled: boolean;
}

export interface PushLedgerControllerOptions {
	readonly runId: string;
	readonly runDir: string;
	readonly bus: EventBus;
	readonly store: Store;
	readonly policy: BoardPushPolicy;
	readonly isAgentParked: (agentId: string) => boolean;
	readonly resolveHandle?: (agentId: string) => string | undefined;
	/** Optional clock override for deterministic unit tests. */
	readonly now?: () => number;
}

export function normalizeToolBaseName(raw: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return "";
	const dunderIdx = trimmed.lastIndexOf("__");
	if (dunderIdx >= 0 && dunderIdx + 2 < trimmed.length) {
		return trimmed.slice(dunderIdx + 2);
	}
	return trimmed;
}

const QUICK_EPHEMERAL_READ_TOOLS = new Set([
	"read_file",
	"read",
	"view_file",
	"view_file_outline",
	"view_code_item",
	"grep",
	"grep_search",
	"ripgrep",
	"rg",
	"glob",
	"find_by_name",
	"list_dir",
	"ls",
	"stat",
	"cat",
]);

/**
 * Strict allowlist of fast local read-only tools safe to prune if their `tool_result` event
 * is dropped by an ACP driver and the model advances to a later tool wave.
 * Everything else (shell, subagents, web fetch, MCP tools, edits) is NEVER pruned early.
 */
export function isQuickEphemeralReadTool(raw: string): boolean {
	return QUICK_EPHEMERAL_READ_TOOLS.has(normalizeToolBaseName(raw));
}

export function isBoardToolName(raw: string): boolean {
	const base = normalizeToolBaseName(raw);
	if (BOARD_TOOL_NAMES.has(base)) return true;
	for (const name of BOARD_TOOL_NAMES) {
		if (base.endsWith(`_${name}`)) return true;
	}
	return false;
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

/**
 * Isolated Arm B Push-Ledger scheduler & 4-path driver-native dispatcher:
 * - Path 1 (all drivers): MCP piggyback footer
 * - Path 2a (`supportsSteer: true` — Codex/Pi): native `turn/steer`
 * - Path 2b (`claude-cli`): `sh`-guarded `PostToolUse` drop-file + `.ack` confirmation
 * - Path 2c (`agy-acp`, `grok-acp`): safe post-`tool_result` (`inFlightToolCount === 0`) ACP checkpoint-resume
 *
 * Completely absent (`undefined`) when `boardPushMode === "off"`, guaranteeing zero Arm A blast radius.
 */
export class PushLedgerController {
	readonly ledger: BoardNotificationLedger;
	private readonly runId: string;
	private readonly runDir: string;
	private readonly bus: EventBus;
	private readonly store: Store;
	private readonly isAgentParked: (agentId: string) => boolean;
	private readonly nowFn: () => number;

	private readonly intervalMs: number;
	private readonly localToolStreakThreshold: number;
	private readonly minGapMs: number;
	private readonly maxPushesPerTurn: number;
	private readonly maxItemsPerPush: number;
	private readonly maxBytesPerPush: number;
	private readonly allowCheckpointResume: boolean;

	private readonly agents = new Map<string, TrackedPushAgent>();
	private readonly unsubBus: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private disposed = false;

	constructor(opts: PushLedgerControllerOptions) {
		this.runId = opts.runId;
		this.runDir = resolve(opts.runDir);
		this.bus = opts.bus;
		this.store = opts.store;
		this.isAgentParked = opts.isAgentParked;
		this.nowFn = opts.now ?? (() => Date.now());

		this.intervalMs = Math.max(1_000, Math.floor(opts.policy.intervalMs ?? DEFAULT_INTERVAL_MS));
		this.localToolStreakThreshold = Math.max(1, Math.floor(opts.policy.localToolStreakThreshold ?? DEFAULT_TOOL_STREAK_THRESHOLD));
		this.minGapMs = Math.max(0, Math.floor(opts.policy.minGapMs ?? DEFAULT_MIN_GAP_MS));
		this.maxPushesPerTurn = Math.max(1, Math.floor(opts.policy.maxPushesPerTurn ?? DEFAULT_MAX_PUSHES_PER_TURN));
		this.maxItemsPerPush = Math.max(1, Math.floor(opts.policy.maxItemsPerPush ?? DEFAULT_MAX_ITEMS_PER_PUSH));
		this.maxBytesPerPush = Math.max(256, Math.floor(opts.policy.maxBytesPerPush ?? DEFAULT_MAX_BYTES_PER_PUSH));
		this.allowCheckpointResume = opts.policy.allowCheckpointResume !== false;

		this.ledger = new BoardNotificationLedger({
			runId: this.runId,
			store: this.store,
			resolveHandle: opts.resolveHandle,
		});

		this.unsubBus = this.bus.on((ev) => {
			if (this.disposed || ev.runId !== this.runId) return;
			if (ev.type === "board.posted") {
				const postId = typeof ev.data.postId === "string" ? ev.data.postId : undefined;
				if (!postId) return;
				const post = this.store.get("posts", postId);
				if (!post) return;
				this.ledger.recordPost(post);
				if (post.mentions?.length) {
					for (const recipientId of post.mentions) {
						if (!recipientId || recipientId === post.authorAgentId) continue;
						this.maybeDispatchUrgentMention(recipientId);
					}
				}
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
				if (Array.isArray(ev.data.returnedPostIds)) {
					const ids = (ev.data.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0);
					if (ids.length) this.ledger.markSeen(ev.nodeId, ids);
				}
				if (typeof ev.data.postId === "string" && ev.data.postId) {
					this.ledger.markSeen(ev.nodeId, [ev.data.postId]);
				}
			}
		});

		const tickMs = Math.min(15_000, Math.max(500, Math.floor(Math.min(this.intervalMs, Math.max(1_000, this.minGapMs)) / 2)));
		this.timer = setInterval(() => this.tick(), tickMs);
		this.timer.unref?.();
	}

	/**
	 * Resolve a safe, sandbox-readable drop-file path for Claude `PostToolUse` hook delivery.
	 * Falls back to `os.tmpdir()` if any deniedReadPath is an ancestor of `<runDir>/ledger-hooks`.
	 */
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
	}): void {
		const now = this.nowFn();
		this.agents.set(params.agentId, {
			agentId: params.agentId,
			handle: params.handle,
			driverKind: params.driverKind,
			supportsSteer: params.supportsSteer,
			supportsResume: params.supportsResume,
			hookFile: params.hookFile,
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

	onOuterTurnStart(agentId: string, opts: { hasOutputSchema?: boolean } = {}): void {
		const entry = this.agents.get(agentId);
		this.ledger.initAgentCursor(agentId);
		this.ledger.resetTurnPushes(agentId);
		if (!entry) return;
		entry.inTurn = true;
		entry.inOutputSchemaTurn = Boolean(opts.hasOutputSchema);
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		entry.armedTrigger = undefined;
		entry.pendingCheckpoint = undefined;
		entry.lastBoardTouchAtMs = this.nowFn();
		entry.consecutiveLocalTools = 0;
	}

	onOuterTurnEnd(agentId: string): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		// Check if Claude's last tool call consumed an armed hook drop-file right before turn exit.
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
		this.ledger.markSeen(agentId, postIds);
	}

	/**
	 * Path 1 (all 8 drivers): Zero-extra-turn MCP piggyback inside `wrapToolsWithInboxPiggyback`.
	 * Marks the tool's own `returnedPostIds`/`postId` seen BEFORE collecting the delta so
	 * `board_search`/`board_visit`/`board_wait` never echo posts they just returned.
	 */
	appendMcpPiggyback(agentId: string, toolName: string, out: ToolResult): ToolResult {
		const prevData = out.data && typeof out.data === "object" ? (out.data as Record<string, unknown>) : {};
		const prevReturned = Array.isArray(prevData.returnedPostIds)
			? (prevData.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)
			: [];
		if (prevReturned.length) this.ledger.markSeen(agentId, prevReturned);
		if (typeof prevData.postId === "string" && prevData.postId) {
			this.ledger.markSeen(agentId, [prevData.postId]);
		}

		const now = this.nowFn();
		const entry = this.agents.get(agentId);
		if (entry) {
			// If an earlier local tool already consumed a Claude PostToolUse hook, commit its cursor
			// before collecting the MCP delta; if the drop-file is still unconsumed on disk, disarm it
			// now so this MCP tool's own PostToolUse hook doesn't double-deliver the exact same posts.
			this.reconcileClaudeHookAck(entry);
			if (entry.pendingHook) {
				this.cleanupHookFiles(entry);
				entry.pendingHook = undefined;
			}
			if (isBoardToolName(toolName)) {
				entry.consecutiveLocalTools = 0;
				entry.lastBoardTouchAtMs = now;
			}
		}

		// Ensure cursor is initialized even if a tool runs before `onOuterTurnStart` in direct tests.
		this.ledger.initAgentCursor(agentId);
		const delta = this.ledger.collectDelta(agentId, {
			maxItems: this.maxItemsPerPush,
			maxBytes: this.maxBytesPerPush,
		});
		if (!delta) return out;

		const streak = entry?.consecutiveLocalTools ?? 0;
		this.ledger.commitDelivered(agentId, delta, { countAsLivePush: false, now });
		if (entry) {
			entry.consecutiveLocalTools = 0;
			entry.lastBoardTouchAtMs = now;
			entry.armedTrigger = undefined;
		}

		const footer = `\n\n---\n${delta.text}`;
		const addedBytes = Buffer.byteLength(footer, "utf8");
		const prevNotifBytes =
			typeof prevData.notificationBytes === "number" && Number.isFinite(prevData.notificationBytes)
				? Math.max(0, prevData.notificationBytes)
				: 0;

		this.emitDeliveryEvents(agentId, delta, {
			via: "mcp_piggyback",
			deliveredVia: "push_ledger_piggyback",
			trigger: "mcp_piggyback",
			localToolStreak: streak,
			bytes: addedBytes,
		});

		const mergedReturned = [...new Set([...prevReturned, ...delta.postIds])];
		return {
			...out,
			text: `${out.text}${footer}`,
			data: {
				...prevData,
				notificationBytes: prevNotifBytes + addedBytes,
				returnedPostIds: mergedReturned,
			},
		};
	}

	hasPendingCheckpoint(agentId: string): boolean {
		return Boolean(this.agents.get(agentId)?.pendingCheckpoint);
	}

	/**
	 * Cancel a pending ACP checkpoint without committing the cursor (e.g., if `TriggerEngine`
	 * stall escalation took precedence, or the turn finished naturally before `session/cancel` landed).
	 */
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

	/**
	 * Called inside `SwarmOS.runTurn()` strictly AFTER the yielded `agent.turn` event is emitted,
	 * committing the cursor and emitting `board.ledger_pushed(via: "checkpoint_resume")`.
	 */
	commitCheckpointYield(agentId: string): LedgerDelta | undefined {
		const entry = this.agents.get(agentId);
		const pending = entry?.pendingCheckpoint;
		if (!entry || !pending) return undefined;
		entry.pendingCheckpoint = undefined;
		entry.inFlightTools.clear();
		entry.inFlightAnonymousCount = 0;
		entry.toolWave = 0;
		entry.sawResultInCurrentWave = false;
		const now = this.nowFn();
		this.ledger.commitDelivered(agentId, pending.delta, { countAsLivePush: true, now });
		entry.consecutiveLocalTools = 0;
		entry.lastBoardTouchAtMs = now;
		entry.armedTrigger = undefined;
		this.emitDeliveryEvents(agentId, pending.delta, {
			via: "checkpoint_resume",
			deliveredVia: "push_ledger_resume",
			trigger: pending.trigger,
			localToolStreak: pending.localToolStreak,
			bytes: pending.delta.bytes,
		});
		return pending.delta;
	}

	/** Trigger an immediate cadence check (also exposed for deterministic tests). */
	tick(): void {
		if (this.disposed) return;
		const now = this.nowFn();
		for (const entry of this.agents.values()) {
			this.reconcileClaudeHookAck(entry);
			if (!this.isEligibleForLivePush(entry, now, false)) continue;
			const dueByTime = now - entry.lastBoardTouchAtMs >= this.intervalMs;
			const dueByStreak = entry.consecutiveLocalTools >= this.localToolStreakThreshold;
			if (!dueByTime && !dueByStreak) continue;
			if (!this.ledger.hasUnread(entry.agentId)) continue;
			const trigger: LedgerPushTrigger = dueByStreak ? "tool_streak" : "interval";
			this.dispatchLivePush(entry, trigger, now);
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

	private inFlightCount(entry: TrackedPushAgent): number {
		return entry.inFlightTools.size + entry.inFlightAnonymousCount;
	}

	private onDriverToolCall(agentId: string, data: Record<string, unknown>): void {
		const entry = this.agents.get(agentId);
		if (!entry) return;
		const tool = typeof data.tool === "string" ? data.tool : "";
		const callId = typeof data.callId === "string" && data.callId ? data.callId : undefined;
		const isMcp = data.isMcp === true;

		// Strict allowlist cleanup: once the model receives a tool_result and enters a new wave,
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
		if (callId) {
			entry.inFlightTools.delete(callId);
		} else if (entry.inFlightAnonymousCount > 0) {
			entry.inFlightAnonymousCount -= 1;
		}
		entry.sawResultInCurrentWave = true;

		// Confirm Claude PostToolUse hook consumption as soon as the tool result arrives.
		this.reconcileClaudeHookAck(entry);

		const now = this.nowFn();
		// Check if an armed trigger or threshold-crossing tool_streak should dispatch right now.
		const trigger: LedgerPushTrigger | undefined =
			entry.armedTrigger ??
			(entry.consecutiveLocalTools >= this.localToolStreakThreshold ? "tool_streak" : undefined);
		if (!trigger) return;
		const isUrgent = trigger === "mention_urgent";
		if (!this.isEligibleForLivePush(entry, now, isUrgent)) return;
		if (!this.ledger.hasUnread(agentId)) {
			entry.armedTrigger = undefined;
			return;
		}
		this.dispatchLivePush(entry, trigger, now);
	}

	private maybeDispatchUrgentMention(recipientId: string): void {
		const entry = this.agents.get(recipientId);
		if (!entry) return;
		const now = this.nowFn();
		if (!this.isEligibleForLivePush(entry, now, true)) return;
		if (!this.ledger.hasUnread(recipientId)) return;
		this.dispatchLivePush(entry, "mention_urgent", now);
	}

	private isEligibleForLivePush(entry: TrackedPushAgent, now: number, isUrgentMention: boolean): boolean {
		if (!entry.inTurn || entry.inOutputSchemaTurn) return false;
		if (this.isAgentParked(entry.agentId)) return false;
		if (entry.pendingCheckpoint || entry.pendingHook) return false;
		const st = this.ledger.getState(entry.agentId);
		if (st.pushesThisTurn >= this.maxPushesPerTurn) return false;
		if (!isUrgentMention && st.lastPushAtMs > 0 && now - st.lastPushAtMs < this.minGapMs) return false;
		return true;
	}

	private dispatchLivePush(entry: TrackedPushAgent, trigger: LedgerPushTrigger, now: number): void {
		// Path 2a: Native mid-turn steer (`codex-app-server`, `pi-in-process`)
		if (entry.supportsSteer && entry.handle.steer) {
			const delta = this.ledger.collectDelta(entry.agentId, {
				maxItems: this.maxItemsPerPush,
				maxBytes: this.maxBytesPerPush,
			});
			if (!delta) {
				entry.armedTrigger = undefined;
				return;
			}
			const streak = entry.consecutiveLocalTools;
			this.ledger.commitDelivered(entry.agentId, delta, { countAsLivePush: true, now });
			entry.consecutiveLocalTools = 0;
			entry.lastBoardTouchAtMs = now;
			entry.armedTrigger = undefined;
			this.emitDeliveryEvents(entry.agentId, delta, {
				via: "native_steer",
				deliveredVia: "push_ledger_steer",
				trigger,
				localToolStreak: streak,
				bytes: delta.bytes,
			});
			void entry.handle.steer(delta.text).catch(() => {});
			return;
		}

		// Path 2b: Claude `sh`-guarded PostToolUse hook (`claude-cli`)
		if (entry.driverKind === "claude-cli" && entry.hookFile) {
			const delta = this.ledger.collectDelta(entry.agentId, {
				maxItems: this.maxItemsPerPush,
				maxBytes: this.maxBytesPerPush,
			});
			if (!delta) {
				entry.armedTrigger = undefined;
				return;
			}
			const deliveryId = newId("ldgr");
			try {
				const tmpPath = `${entry.hookFile}.tmp.${process.pid}.${now}`;
				writeFileSync(tmpPath, JSON.stringify({ deliveryId, text: delta.text }), "utf8");
				renameSync(tmpPath, entry.hookFile);
				entry.pendingHook = {
					deliveryId,
					delta,
					trigger,
					localToolStreak: entry.consecutiveLocalTools,
				};
				entry.armedTrigger = undefined;
			} catch {
				// Best-effort atomic drop-file write; never disrupt worker execution.
			}
			return;
		}

		// Path 2c: Safe post-tool_result ACP checkpoint-resume (`agy-acp`, `grok-acp` only —
		// never call `interrupt()` on subprocess CLI drivers like `codex-exec`/`gemini-cli`/`grok-cli`
		// whose `interrupt()` kills the child process instead of yielding).
		if (
			this.allowCheckpointResume &&
			!entry.checkpointDisabled &&
			CHECKPOINT_RESUME_DRIVERS.has(entry.driverKind) &&
			entry.supportsResume &&
			entry.handle.interrupt &&
			entry.handle.session.sessionId
		) {
			// Never interrupt mid-command! Arm until `inFlightToolCount === 0` after the tool finishes.
			if (this.inFlightCount(entry) > 0) {
				entry.armedTrigger = trigger;
				return;
			}
			const delta = this.ledger.collectDelta(entry.agentId, {
				maxItems: this.maxItemsPerPush,
				maxBytes: this.maxBytesPerPush,
			});
			if (!delta) {
				entry.armedTrigger = undefined;
				return;
			}
			entry.pendingCheckpoint = {
				delta,
				trigger,
				localToolStreak: entry.consecutiveLocalTools,
			};
			entry.armedTrigger = undefined;
			void entry.handle.interrupt().catch(() => {
				this.cancelPendingCheckpoint(entry.agentId, { disableForAgent: true });
			});
		}
	}

	private reconcileClaudeHookAck(entry: TrackedPushAgent): void {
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
		this.ledger.commitDelivered(entry.agentId, pending.delta, { countAsLivePush: true, now });
		entry.consecutiveLocalTools = 0;
		entry.lastBoardTouchAtMs = now;
		entry.armedTrigger = undefined;
		this.emitDeliveryEvents(entry.agentId, pending.delta, {
			via: "claude_hook",
			deliveredVia: "push_ledger_hook",
			trigger: pending.trigger,
			localToolStreak: pending.localToolStreak,
			bytes: pending.delta.bytes,
		});
	}

	private cleanupHookFiles(entry: TrackedPushAgent): void {
		if (!entry.hookFile) return;
		safeUnlink(entry.hookFile);
		safeUnlink(`${entry.hookFile}.ack`);
	}

	private emitDeliveryEvents(
		agentId: string,
		delta: LedgerDelta,
		opts: {
			via: "mcp_piggyback" | "native_steer" | "claude_hook" | "checkpoint_resume";
			deliveredVia: "push_ledger_piggyback" | "push_ledger_steer" | "push_ledger_hook" | "push_ledger_resume";
			trigger: LedgerPushTrigger;
			localToolStreak: number;
			bytes: number;
		},
	): void {
		this.bus.emit(
			this.runId,
			"board.ledger_pushed",
			{
				recipientAgentId: agentId,
				via: opts.via,
				trigger: opts.trigger,
				postIds: [...delta.postIds],
				fromCursor: delta.fromCursor,
				toCursor: delta.toCursor,
				bytes: opts.bytes,
				localToolStreak: opts.localToolStreak,
				...(delta.droppedOverflowCount > 0 ? { droppedOverflowCount: delta.droppedOverflowCount } : {}),
			},
			agentId,
		);
		for (const postId of delta.postIds) {
			this.bus.emit(
				this.runId,
				"board.delivered",
				{ postId, recipientAgentId: agentId, via: opts.deliveredVia },
				agentId,
			);
		}
	}
}
