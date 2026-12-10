import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type AgentRecord,
	assertNever,
	type BoardPushMode,
	type BoardPushPolicy,
	type BoardService,
	type BoundOverride,
	type BudgetVector,
	clampReasoningEffort,
	type DecisionModelClient,
	type DriverTier,
	escalateReasoningEffort,
	EventBus,
	type ExecutionControlMode,
	FileArtifactStore,
	type FindingVerifier,
	GitWorktreeManager,
	type Goal,
	type IncomingAgentEnvelope,
	type JsonSchema,
	newId,
	type QuotaPoolRouter,
	type ReasoningEffort,
	Redactor,
	type ReviewLens,
	type Role,
	type Run,
	type RunControlStatus,
	shortHandle,
	type SpawnWorkerRequest,
	type SteerType,
	type Store,
	type SwarmOsApi,
	type TaskRecord,
	type TerminalAgentStatus,
	type ToolDefinition,
	type ToolScope,
	type TopologyOutcome,
	type TopologyPlugin,
	transitionAgentRecord,
	transitionRun,
	type UsageRecord,
	type WorkerActivityEvent,
	type WorkerHandle,
	type WorkerSession,
	type WorkerTurnResult,
} from "@one-piece/core";
import { synthesizeHandoffFile } from "@one-piece/drivers";
import { createFrozenDispatcherTool, materializeToolSchemas, McpBusServer } from "@one-piece/mcp-bus";
import {
	type FamilyMetaInfo,
	SwarmRedditService,
	swarmRedditTools,
} from "@one-piece/module-reddit";
import { LocalSecretBroker, type SecretSpec } from "@one-piece/module-secrets";
import { spillLargeOutput, workspaceTools } from "@one-piece/module-workspace";
import { type PoolConfig, Scheduler, schedulerTools } from "@one-piece/scheduler";
import { CloseoutController } from "./closeout.ts";
import { createCodeModeTool } from "./codemode.ts";
import { RunControlController } from "./control-plane.ts";
import {
	buildDeterministicFieldGuide,
	DEFAULT_FIELD_GUIDE_MAX_LINES,
	enforceLineBudget,
	mirrorFieldGuideToWorktree,
	probeWorkspaceEnvironment,
	writeFieldGuideFile,
} from "./field-guide.ts";
import { IntegrationPipeline } from "./integration.ts";
import { type BoardPushController, PushFeedController } from "./push-feed.ts";
import { PushLedgerController } from "./push-ledger.ts";
import { FileSkillRegistry, loadSkillTool } from "./skills.ts";
import { createTopology, TOPOLOGY_NAMES, type TopologyName } from "./topologies/index.ts";
import { TriggerEngine } from "./triggers.ts";
import { TrustLayer } from "./trust.ts";

export interface SwarmOsConfig {
	runId?: string;
	runDir: string;
	workspace: string;
	topology: string;
	goal: Goal;
	budget?: BudgetVector;
	reservePct?: number;
	wallSeconds?: number;
	/** Wait-excluded active execution time limit in seconds (pauses automatically while all unparked workers wait on provider permits/cooldowns/backoff). */
	activeSeconds?: number;
	/** Non-preemptible closeout grace window in ms after macro exploration cutoff (default 300_000). */
	closeoutGraceMs?: number;
	/** Run-level paths kernel-blocked from reading for every worker and scheduled job. */
	deniedReadPaths?: readonly string[];
	pools?: PoolConfig[];
	secrets?: SecretSpec[];
	verifier?: FindingVerifier;
	enableBlindReview?: boolean;
	/** Composable decorrelated review lenses (e.g. ["blind-diff", "transcript-audit"]). */
	reviewLenses?: ReviewLens[];
	maxRepeatedTurns?: number;
	networkOffWorkers?: boolean;
	/** Allow workers to reach the local Docker daemon socket (for offline benchmark containers via `./.eval-exec`). */
	allowDockerSocket?: boolean;
	/** Additional directories to scan for curated SKILL.md folders. */
	skillsDirs?: string[];
	/** Automatically roll over bloated in-process sessions via .swarm/HANDOFF.md after 2 compactions (default true). */
	autoHandoffOnSecondCompaction?: boolean;
	/** Seed & inject KV-cache-safe wave-boundary Field Guide snapshots (default true). */
	enableFieldGuide?: boolean;
	/** Hard line ceiling for `.swarm/field-guide/index.md` (default 80). */
	fieldGuideMaxLines?: number;
	/** Optional System-1 calibrated Decision Model client (e.g., TypeSafe Jev). */
	decisionClient?: DecisionModelClient;
	/** Execution control mode: `"research"` (pausable, human checkpoints) or `"eval"` (strictly unpausable, variance-free). */
	controlMode?: ExecutionControlMode;
	/** Optional run-level DM exposure policy ("none" disables private dm_send/dm_inbox across all agents in the run). */
	dmsMode?: "none" | "read-write";
	/** Optional run-level Push-Ledger notification mode ("off" default; "push-ledger" enables Arm B). */
	boardPushMode?: BoardPushMode;
	/** Optional cadence/budget overrides when `boardPushMode === "push-ledger"`. */
	boardPushPolicy?: Omit<BoardPushPolicy, "mode">;
	/** Optional per-role reasoning effort defaults (tweakable at run/config/CLI level; per-spawn `effort` still takes precedence). */
	effortPolicyByRole?: Partial<Record<Role, ReasoningEffort>>;
	rawConfig?: Record<string, unknown>;
	store: Store;
	router: QuotaPoolRouter;
}

const DEFAULT_LEASE_MS = 180_000;
const TIER_ORDER: readonly DriverTier[] = ["sidekick", "standard", "frontier"];

function nextHigherTier(tier: DriverTier): DriverTier | undefined {
	const idx = TIER_ORDER.indexOf(tier);
	return idx >= 0 && idx + 1 < TIER_ORDER.length ? TIER_ORDER[idx + 1] : undefined;
}

function isOpenAiEditModel(model?: string): boolean {
	return Boolean(model && /(?:^|[/_-])(gpt|codex|o[134])(?:[^a-z]|$)/i.test(model));
}

export type SpawnedChildOutcome = {
	readonly agentId: string;
	readonly handle: string;
	readonly role: Role;
	readonly branch?: string;
	readonly subtreeId?: string;
	readonly boardChannel?: string;
	readonly findingId?: string;
	readonly revision?: number;
	readonly summary: string;
} & (
	| { readonly status: "completed" | "yielded" | "interrupted"; readonly commitSha?: string; readonly score?: number }
	| { readonly status: "rate_limited" | "failed"; readonly commitSha?: never; readonly score?: never }
);

/**
 * Layer B — Thin Shared Swarm OS.
 * Owns event logging, reactive triggers, worktrees, content-addressed artifacts,
 * resource scheduler, trust/verification, local MCP bus, and multi-CLI quota failover.
 * Topology plugins sit cleanly on top and never touch Pi or CLI-specific internals.
 */
type BudgetClockState =
	| { readonly phase: "unbounded" }
	| {
		readonly phase: "active";
		readonly reserveTimer: ReturnType<typeof setTimeout>;
		readonly hardTimer: ReturnType<typeof setTimeout>;
		readonly reserveDeadlineMs: number;
		readonly hardDeadlineMs: number;
	}
	| {
		readonly phase: "paused";
		readonly remainingReserveMs: number;
		readonly remainingHardMs: number;
	}
	| { readonly phase: "expired" }
	| { readonly phase: "disposed" };

export class SwarmOS implements SwarmOsApi {
	readonly runId: string;
	readonly runDir: string;
	readonly subtreeId = "root";
	readonly depth = 0;
	readonly bus: EventBus;
	readonly store: Store;
	readonly worktrees: GitWorktreeManager;
	readonly artifacts: FileArtifactStore;
	readonly reddit: SwarmRedditService;
	readonly board: BoardService;
	readonly scheduler: Scheduler;
	readonly secrets: LocalSecretBroker;
	readonly trust: TrustLayer;
	readonly router: QuotaPoolRouter;
	readonly mcp: McpBusServer;
	readonly skills: FileSkillRegistry;
	readonly integration: IntegrationPipeline;
	readonly decisionClient?: DecisionModelClient;
	readonly controlMode: ExecutionControlMode;
	readonly fieldGuidePath: string;

	private currentRun: Run;
	private readonly control: RunControlController;
	private readonly unsubBestPointer: () => void;
	private readonly unsubBoardInbox: () => void;
	private readonly reservePct: number;
	private readonly wallSeconds?: number;
	private readonly activeSeconds?: number;
	private readonly closeoutGraceMs: number;
	private readonly runDeniedReadPaths: readonly string[];
	private readonly startedAt: number;
	private activeTurnCount = 0;
	private parkedTurnCount = 0;
	private waitingForProviderCount = 0;
	private humanPaused = false;
	private waitPausedSinceMs?: number;
	private totalWaitPausedMs = 0;
	private totalProviderWaitedMs = 0;
	private totalParkedWaitMs = 0;
	private totalWorkerActiveMs = 0;
	private readonly unreadInbox = new Map<string, IncomingAgentEnvelope[]>();
	private readonly deliveredEnvelopeIdsByAgent = new Map<string, Set<string>>();
	private readonly incomingWaiters = new Map<string, Set<() => void>>();
	private readonly familyResolvers = new Set<{
		resolveFamilyMeta?: (subtreeId: string) => FamilyMetaInfo | undefined;
		resolveSubtreeByChannel?: (channel: string) => string | undefined;
	}>();
	private readonly recentToolsByAgent = new Map<string, Array<{ ts: number; tool: string; isError?: boolean }>>();
	private closeoutArmed = false;
	private closeoutGraceTimer?: ReturnType<typeof setTimeout>;
	private readonly networkOffWorkers: boolean;
	private readonly allowDockerSocket: boolean;
	readonly dmsMode?: "none" | "read-write";
	readonly boardPushMode: BoardPushMode;
	private readonly pushLedger?: BoardPushController;
	private readonly pushFeed?: PushFeedController;
	private readonly effortPolicyByRole?: Partial<Record<Role, ReasoningEffort>>;
	private readonly autoHandoffOnSecondCompaction: boolean;
	private readonly fieldGuideMaxLines: number;
	private fieldGuideState:
		| { readonly status: "disabled"; readonly cachedProbe?: string; readonly wave: number }
		| { readonly status: "enabled"; readonly baseEnvProbe: string; readonly wave: number; readonly snapshot: string };
	private readonly triggers: TriggerEngine;
	private readonly closeout: CloseoutController;
	private readonly spawnedChildren = new Map<
		string,
		{
			agentId: string;
			parentAgentId: string;
			role: Role;
			handle: string;
			subtreeId: string;
			kind: "agent" | "topology";
			rootSubAgentId?: string;
			promise: Promise<SpawnedChildOutcome>;
			cancel: () => void;
			steer: (msg: string) => Promise<void>;
		}
	>();
	private readonly activeHandles = new Map<
		string,
		{
			handle: WorkerHandle;
			abort: AbortController;
			lifecycleSignal: AbortSignal;
			workspace: string;
			deniedReadPaths: readonly string[];
			armEscalation: (reason: string) => boolean;
			isParked: boolean;
			parkedSinceMs?: number;
			activeTurnStartedAt?: number;
			currentTurnParkedWaitMs: number;
		}
	>();
	private readonly workAbort = new AbortController();
	private readonly closeoutAbort = new AbortController();
	private wallBudgetState: BudgetClockState = { phase: "unbounded" };
	private activeBudgetState: BudgetClockState = { phase: "unbounded" };
	private lifecycle:
		| { readonly kind: "ready" }
		| { readonly kind: "executing"; readonly topology: string }
		| { readonly kind: "disposed" } = { kind: "ready" };

	private constructor(
		cfg: SwarmOsConfig,
		runId: string,
		bus: EventBus,
		mcp: McpBusServer,
	) {
		this.runId = runId;
		this.runDir = resolve(cfg.runDir);
		mkdirSync(this.runDir, { recursive: true });
		this.store = cfg.store;
		this.bus = bus;
		this.mcp = mcp;
		this.router = cfg.router;
		this.router.attachBus?.(this.bus, this.runId);
		this.reservePct = cfg.reservePct ?? 0.12;
		this.wallSeconds = cfg.wallSeconds;
		this.activeSeconds = cfg.activeSeconds;
		this.closeoutGraceMs = cfg.closeoutGraceMs ?? 300_000;
		this.runDeniedReadPaths = cfg.deniedReadPaths ? [...cfg.deniedReadPaths] : [];
		this.startedAt = Date.now();
		this.networkOffWorkers = cfg.networkOffWorkers ?? false;
		this.allowDockerSocket = cfg.allowDockerSocket ?? false;
		this.dmsMode = cfg.dmsMode;
		this.boardPushMode = cfg.boardPushMode ?? "off";
		this.effortPolicyByRole = cfg.effortPolicyByRole;
		this.autoHandoffOnSecondCompaction = cfg.autoHandoffOnSecondCompaction ?? true;
		this.fieldGuideMaxLines = cfg.fieldGuideMaxLines ?? DEFAULT_FIELD_GUIDE_MAX_LINES;
		this.fieldGuidePath = join(this.runDir, "field-guide", "index.md");

		this.worktrees = new GitWorktreeManager(cfg.workspace, this.runDir, this.runId);
		if (cfg.enableFieldGuide ?? true) {
			const baseEnvProbe = probeWorkspaceEnvironment(cfg.workspace, this.worktrees.baseSha);
			const snapshot = enforceLineBudget(baseEnvProbe, this.fieldGuideMaxLines);
			writeFieldGuideFile(this.fieldGuidePath, snapshot);
			this.fieldGuideState = { status: "enabled", baseEnvProbe, wave: 0, snapshot };
		} else {
			this.fieldGuideState = { status: "disabled", wave: 0 };
		}
		this.artifacts = new FileArtifactStore(this.runId, this.runDir, this.bus);
		this.reddit = new SwarmRedditService(this.bus, {
			resolveSubtreeByChannel: (channel) => {
				for (const r of this.familyResolvers) {
					const matched = r.resolveSubtreeByChannel?.(channel);
					if (matched) return matched;
				}
				return undefined;
			},
			resolveFamilyMeta: (subtreeId) => {
				for (const r of this.familyResolvers) {
					const meta = r.resolveFamilyMeta?.(subtreeId);
					if (meta) return meta;
				}
				return undefined;
			},
			isLiveReachable: (agentId) => this.activeHandles.has(agentId),
		});
		this.board = this.reddit.board;
		this.decisionClient = cfg.decisionClient;
		if (this.boardPushMode === "push-ledger") {
			this.pushLedger = new PushLedgerController({
				runId: this.runId,
				runDir: this.runDir,
				bus: this.bus,
				store: this.store,
				policy: { mode: "push-ledger", ...(cfg.boardPushPolicy ?? {}) },
				isAgentParked: (id) => Boolean(this.activeHandles.get(id)?.isParked),
				resolveHandle: (id) => this.store.get("agents", id)?.handle,
			});
		} else if (this.boardPushMode === "jev-feed") {
			this.pushFeed = new PushFeedController({
				runId: this.runId,
				runDir: this.runDir,
				bus: this.bus,
				store: this.store,
				policy: { mode: "jev-feed", ...(cfg.boardPushPolicy ?? {}) },
				decisionClient: this.decisionClient,
				isAgentParked: (id) => Boolean(this.activeHandles.get(id)?.isParked),
				resolveHandle: (id) => this.store.get("agents", id)?.handle,
			});
			this.pushLedger = this.pushFeed;
		}
		this.controlMode = cfg.controlMode ?? "research";
		this.control = new RunControlController({
			runId: this.runId,
			runDir: this.runDir,
			mode: this.controlMode,
			store: this.store,
			bus: this.bus,
			onPause: () => {
				this.humanPaused = true;
				this.pauseWallBudgetTimers();
				this.syncActiveClockPauseState();
			},
			onResume: () => {
				this.humanPaused = false;
				this.resumeWallBudgetTimers();
				this.syncActiveClockPauseState();
			},
			onLiveSteer: (message, targetAgentId) => {
				for (const [id] of this.activeHandles.entries()) {
					if (targetAgentId && id !== targetAgentId) continue;
					this.deliverSteer("human-researcher", id, {
						steerType: "human",
						body: `[Human researcher steer] ${message}`,
					});
				}
			},
			onCoalesce: (reason) => {
				this.enterCloseoutPhase(`Coalesce requested: ${reason}`);
			},
		});
		this.unsubBestPointer = this.bus.on((ev) => {
			if (ev.runId !== this.runId || ev.type !== "finding.verdict") return;
			const fid = typeof ev.data.findingId === "string" ? ev.data.findingId : undefined;
			if (!fid) return;
			const finding = this.store.get("findings", fid);
			if (!finding || finding.status !== "accepted") return;
			const sub = finding.submissions.at(-1);
			if (!sub) return;
			this.control.updateBestSoFar({
				runId: this.runId,
				findingId: finding.id,
				revision: sub.revision,
				score: finding.score ?? sub.score,
				accepted: true,
				artifactSha256: sub.artifactSha256,
				snapshotDir: sub.snapshotDir,
				claim: finding.claim,
				updatedAt: Date.now(),
			});
		});
		this.unsubBoardInbox = this.bus.on((ev) => {
			if (ev.runId !== this.runId) return;
			if (ev.type === "mcp.tool_call" && ev.nodeId && typeof ev.data.tool === "string") {
				this.recordRecentTool(ev.nodeId, ev.data.tool, false);
				return;
			}
			if (ev.type === "board.posted") {
				const postId = typeof ev.data.postId === "string" ? ev.data.postId : undefined;
				if (!postId) return;
				const post = this.store.get("posts", postId);
				if (!post || !post.mentions?.length) return;
				const recipients = new Set<string>(post.mentions);
				recipients.delete(post.authorAgentId);
				for (const recipientId of recipients) {
					if (this.pushLedger) {
						// Under Push-Ledger, only wake actively parked awaiters via unreadInbox;
						// active workers receive `@mentions` exclusively through PushLedgerController (no double-steer).
						const waiters = this.incomingWaiters.get(recipientId);
						if (waiters && waiters.size > 0) {
							this.enqueueDelivery(recipientId, { kind: "mention", post });
							this.pushLedger.markSeen(recipientId, [post.id]);
						}
					} else {
						this.enqueueDelivery(recipientId, { kind: "mention", post });
					}
				}
				return;
			}
			if (ev.type === "dm.sent") {
				const dmId = typeof ev.data.dmId === "string" ? ev.data.dmId : undefined;
				if (!dmId) return;
				const dm = this.store.get("dms", dmId);
				if (!dm || !dm.toAgentIds.length) return;
				const recipients = new Set<string>(dm.toAgentIds);
				recipients.delete(dm.fromAgentId);
				for (const recipientId of recipients) {
					this.enqueueDelivery(recipientId, { kind: "dm", dm });
				}
			}
		});
		this.secrets = new LocalSecretBroker(this.runId, this.bus, { secrets: cfg.secrets ?? [] });
		this.skills = new FileSkillRegistry({ projectDir: cfg.workspace, extraDirs: cfg.skillsDirs });

		const now = Date.now();
		this.currentRun = {
			id: this.runId,
			topology: cfg.topology,
			goal: cfg.goal,
			budget: { ...(cfg.budget ?? { tokens: 2_000_000, usd: 5 }) },
			spent: {},
			workspace: resolve(cfg.workspace),
			baseCommitSha: this.worktrees.baseSha,
			status: "running",
			config: cfg.rawConfig ?? {},
			createdAt: now,
			updatedAt: now,
		};
		this.bus.save("runs", this.currentRun);

		this.scheduler = new Scheduler(
			{
				runId: this.runId,
				bus: this.bus,
				store: this.store,
				secrets: this.secrets,
				isRunActive: () => this.currentRun.status === "running",
				workspaceOf: (agentId) => this.activeHandles.get(agentId)?.workspace ?? this.store.get("agents", agentId)?.workspace,
				taskIdOf: (agentId) => this.store.get("agents", agentId)?.taskId,
				signalOf: (agentId) => {
					const active = this.activeHandles.get(agentId);
					return active ? AbortSignal.any([active.lifecycleSignal, active.abort.signal]) : this.workAbort.signal;
				},
				deniedReadPathsOf: (agentId) => this.activeHandles.get(agentId)?.deniedReadPaths ?? this.runDeniedReadPaths,
				availableBudget: (unit) => {
					const cap = this.currentRun.budget[unit];
					return cap === undefined ? Infinity : cap - (this.currentRun.spent[unit] ?? 0);
				},
				chargeUnits: (agentId, units) => this.chargeBudget(agentId, undefined, undefined, undefined, units),
			},
			cfg.pools ?? [{ name: "cpu", unit: "cpu_seconds", capacity: 2, kind: "local", description: "local sandboxed CPU, network off" }],
		);

		this.trust = new TrustLayer({
			runId: this.runId,
			runDir: this.runDir,
			bus: this.bus,
			artifacts: this.artifacts,
			verifier: cfg.verifier,
			enableBlindReview: cfg.enableBlindReview ?? false,
			reviewLenses: cfg.reviewLenses,
			spawnReviewer: (req) => this.spawnWorker(req),
		});

		this.closeout = new CloseoutController(this.runId, this.runDir, this.bus, this.trust);
		this.integration = new IntegrationPipeline(this);

		this.triggers = new TriggerEngine({
			runId: this.runId,
			bus: this.bus,
			maxRepeatedTurns: cfg.maxRepeatedTurns ?? 3,
			isInCloseoutReserve: () => this.isInCloseoutReserve(),
			onStall: (agentId, reason) => {
				const active = this.activeHandles.get(agentId);
				if (active) {
					if (active.armEscalation(reason)) {
						void active.handle.interrupt?.().catch(() => {});
						return;
					}
					this.updateAgentStatus(agentId, "stalled", reason);
					active.abort.abort(new Error(reason));
					void active.handle.interrupt?.().catch(() => {});
				}
			},
			onReserveEntered: (reason) => {
				this.enterClosingReserve(reason, this.reservePct);
			},
		});
		this.triggers.start();
		if (this.wallSeconds && this.wallSeconds > 0) {
			const reserveMs = Math.max(1_000, Math.floor(this.wallSeconds * (1 - this.reservePct) * 1000));
			const hardMs = Math.max(reserveMs + 1_000, Math.ceil(this.wallSeconds * 1000));
			this.armWallBudgetTimers(reserveMs, hardMs);
		}
		if (this.activeSeconds && this.activeSeconds > 0) {
			const reserveMs = Math.max(1_000, Math.floor(this.activeSeconds * (1 - this.reservePct) * 1000));
			const hardMs = Math.max(reserveMs + 1_000, Math.ceil(this.activeSeconds * 1000));
			this.armActiveBudgetTimers(reserveMs, hardMs);
		}
	}

	private enterCloseoutPhase(reason: string): void {
		if (this.wallBudgetState.phase === "active") {
			clearTimeout(this.wallBudgetState.reserveTimer);
			clearTimeout(this.wallBudgetState.hardTimer);
			this.wallBudgetState = { phase: "expired" };
		} else if (this.wallBudgetState.phase === "paused") {
			this.wallBudgetState = { phase: "expired" };
		}
		if (this.activeBudgetState.phase === "active") {
			clearTimeout(this.activeBudgetState.reserveTimer);
			clearTimeout(this.activeBudgetState.hardTimer);
			this.activeBudgetState = { phase: "expired" };
		} else if (this.activeBudgetState.phase === "paused") {
			this.activeBudgetState = { phase: "expired" };
		}

		const { next, changed } = transitionRun(this.currentRun, {
			type: "enter_closing",
			reason,
			now: Date.now(),
		});
		if (changed) {
			this.currentRun = next;
			this.bus.save("runs", next);
			this.bus.emit(this.runId, "run.closing", { reason });
		}
		if (!this.workAbort.signal.aborted) {
			this.workAbort.abort(new Error(reason));
		}
		if (!this.closeoutArmed && !this.closeoutAbort.signal.aborted) {
			this.closeoutArmed = true;
			this.closeoutGraceTimer = setTimeout(() => {
				if (!this.closeoutAbort.signal.aborted) {
					this.closeoutAbort.abort(new Error(`Closeout grace (${this.closeoutGraceMs}ms) exceeded`));
				}
			}, Math.max(1_000, this.closeoutGraceMs));
			this.closeoutGraceTimer.unref?.();
		}
	}

	private enterClosingReserve(reason: string, reservePct?: number): void {
		if (this.currentRun.status !== "running") return;
		const { next, changed } = transitionRun(this.currentRun, {
			type: "enter_closing",
			reason,
			now: Date.now(),
		});
		if (changed) {
			this.currentRun = next;
			this.bus.save("runs", this.currentRun);
			this.bus.emit(this.runId, "run.closing", { reason, ...(reservePct !== undefined ? { reservePct } : {}) });
		}
	}

	private armBudgetClock(
		clock: "wall" | "active",
		reserveMs: number,
		hardMs: number,
	): void {
		const now = Date.now();
		const safeReserve = Math.max(50, reserveMs);
		const safeHard = Math.max(safeReserve + 50, hardMs);
		const getState = () => (clock === "wall" ? this.wallBudgetState : this.activeBudgetState);
		const reserveReason = clock === "wall" ? "Wall-clock reserve reached" : "Active runtime reserve reached";
		const hardReason = clock === "wall"
			? `Wall-clock limit (${this.wallSeconds}s) exceeded`
			: `Active runtime limit (${this.activeSeconds}s) exceeded`;

		const reserveTimer = setTimeout(() => {
			if (getState().phase !== "active") return;
			this.enterClosingReserve(reserveReason, this.reservePct);
		}, safeReserve);
		reserveTimer.unref?.();

		const hardTimer = setTimeout(() => {
			if (getState().phase !== "active") return;
			this.enterCloseoutPhase(hardReason);
		}, safeHard);
		hardTimer.unref?.();

		const nextState: BudgetClockState = {
			phase: "active",
			reserveTimer,
			hardTimer,
			reserveDeadlineMs: now + safeReserve,
			hardDeadlineMs: now + safeHard,
		};
		if (clock === "wall") this.wallBudgetState = nextState;
		else this.activeBudgetState = nextState;
	}

	private pauseBudgetClock(clock: "wall" | "active"): void {
		const state = clock === "wall" ? this.wallBudgetState : this.activeBudgetState;
		if (state.phase !== "active") return;
		const now = Date.now();
		clearTimeout(state.reserveTimer);
		clearTimeout(state.hardTimer);
		const remainingReserveMs = Math.max(50, state.reserveDeadlineMs - now);
		const remainingHardMs = Math.max(remainingReserveMs + 50, state.hardDeadlineMs - now);
		const paused: BudgetClockState = { phase: "paused", remainingReserveMs, remainingHardMs };
		if (clock === "wall") this.wallBudgetState = paused;
		else this.activeBudgetState = paused;
	}

	private resumeBudgetClock(clock: "wall" | "active"): void {
		const state = clock === "wall" ? this.wallBudgetState : this.activeBudgetState;
		if (state.phase !== "paused") return;
		this.armBudgetClock(clock, state.remainingReserveMs, state.remainingHardMs);
	}

	private armWallBudgetTimers(reserveMs: number, hardMs: number): void {
		this.armBudgetClock("wall", reserveMs, hardMs);
	}

	private armActiveBudgetTimers(reserveMs: number, hardMs: number): void {
		this.armBudgetClock("active", reserveMs, hardMs);
	}

	private pauseWallBudgetTimers(): void {
		this.pauseBudgetClock("wall");
	}

	private resumeWallBudgetTimers(): void {
		this.resumeBudgetClock("wall");
	}

	private pauseActiveBudgetTimers(): void {
		this.pauseBudgetClock("active");
	}

	private resumeActiveBudgetTimers(): void {
		this.resumeBudgetClock("active");
	}

	private syncActiveClockPauseState(): void {
		const effectiveActiveTurns = Math.max(0, this.activeTurnCount - this.parkedTurnCount);
		const shouldPauseActive = this.humanPaused || (effectiveActiveTurns === 0 && this.waitingForProviderCount > 0);
		if (shouldPauseActive && this.waitPausedSinceMs === undefined) {
			this.waitPausedSinceMs = Date.now();
			this.pauseActiveBudgetTimers();
		} else if (!shouldPauseActive && this.waitPausedSinceMs !== undefined) {
			this.totalWaitPausedMs += Math.max(0, Date.now() - this.waitPausedSinceMs);
			this.waitPausedSinceMs = undefined;
			this.resumeActiveBudgetTimers();
		}
	}

	private async trackProviderWait<T>(fn: () => Promise<T>): Promise<T> {
		const t0 = Date.now();
		this.waitingForProviderCount += 1;
		this.syncActiveClockPauseState();
		try {
			return await fn();
		} finally {
			this.totalProviderWaitedMs += Math.max(0, Date.now() - t0);
			this.waitingForProviderCount = Math.max(0, this.waitingForProviderCount - 1);
			this.syncActiveClockPauseState();
		}
	}

	private beginActiveTurn(agentId: string): () => { grossMs: number; execMs: number; parkedMs: number } {
		const t0 = Date.now();
		this.activeTurnCount += 1;
		const active = this.activeHandles.get(agentId);
		if (active) {
			active.activeTurnStartedAt = t0;
			active.currentTurnParkedWaitMs = 0;
		}
		this.syncActiveClockPauseState();
		let ended = false;
		return () => {
			if (ended) return { grossMs: 0, execMs: 0, parkedMs: 0 };
			ended = true;
			const grossMs = Math.max(0, Date.now() - t0);
			const entry = this.activeHandles.get(agentId);
			const parkedMs = entry ? Math.min(grossMs, entry.currentTurnParkedWaitMs) : 0;
			if (entry) {
				entry.activeTurnStartedAt = undefined;
				entry.currentTurnParkedWaitMs = 0;
			}
			const execMs = Math.max(0, grossMs - parkedMs);
			this.totalWorkerActiveMs += execMs;
			this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
			this.syncActiveClockPauseState();
			return { grossMs, execMs, parkedMs };
		};
	}

	async withParkedWait<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
		const active = this.activeHandles.get(agentId);
		const alreadyParked = Boolean(active?.isParked);
		const t0 = Date.now();
		if (active && !alreadyParked) {
			active.isParked = true;
			active.parkedSinceMs = t0;
			this.parkedTurnCount += 1;
			active.handle.selection.park?.();
			this.syncActiveClockPauseState();
		}
		try {
			return await fn();
		} finally {
			if (active && !alreadyParked) {
				const delta = Math.max(0, Date.now() - t0);
				active.isParked = false;
				active.parkedSinceMs = undefined;
				active.currentTurnParkedWaitMs += delta;
				this.totalParkedWaitMs += delta;
				this.parkedTurnCount = Math.max(0, this.parkedTurnCount - 1);
				active.handle.selection.unpark?.();
				this.syncActiveClockPauseState();
			}
		}
	}

	private recordRecentTool(agentId: string, tool: string, isError?: boolean): void {
		const list = this.recentToolsByAgent.get(agentId) ?? [];
		list.push({ ts: Date.now(), tool, isError });
		if (list.length > 10) list.splice(0, list.length - 10);
		this.recentToolsByAgent.set(agentId, list);
	}

	registerFamilyResolver(resolver: {
		resolveFamilyMeta?: (subtreeId: string) => FamilyMetaInfo | undefined;
		resolveSubtreeByChannel?: (channel: string) => string | undefined;
	}): () => void {
		this.familyResolvers.add(resolver);
		return () => {
			this.familyResolvers.delete(resolver);
		};
	}

	private envelopeKey(env: IncomingAgentEnvelope): string {
		switch (env.kind) {
			case "dm":
				return `dm:${env.dm.id}`;
			case "mention":
				return `mention:${env.post.id}`;
			case "steer":
				return `steer:${env.steerId}`;
			default:
				return assertNever(env, "Unhandled IncomingAgentEnvelope");
		}
	}

	private formatNativeSteerLine(env: IncomingAgentEnvelope): string {
		switch (env.kind) {
			case "dm": {
				const from = env.dm.fromHandle ?? env.dm.fromAgentId;
				return `[Private DM from @${from} (${env.dm.id}) — reply via dm_send(reply_to="${env.dm.id}", text="...")]: ${env.dm.body.slice(0, 600)}`;
			}
			case "mention": {
				const from = env.post.authorHandle ?? env.post.authorAgentId;
				const chan = env.post.channel ?? "swarm";
				return `[@mention in #${chan} from @${from} (${env.post.id}) — reply via board_post(reply_to="${env.post.id}", text="...")]: ${env.post.body.slice(0, 600)}`;
			}
			case "steer": {
				const from = env.fromHandle ?? env.fromAgentId;
				const ref = env.sourcePostId ? ` ref=${env.sourcePostId}` : "";
				return `[Steer (${env.steerType}) from @${from}${ref}]: ${env.body.slice(0, 600)}`;
			}
			default:
				return assertNever(env, "Unhandled IncomingAgentEnvelope");
		}
	}

	private enqueueDelivery(
		recipientId: string,
		env: IncomingAgentEnvelope,
	): "await_wakeup" | "native_steer" | "mcp_piggyback" | "skipped" {
		const key = this.envelopeKey(env);
		let deliveredSet = this.deliveredEnvelopeIdsByAgent.get(recipientId);
		if (!deliveredSet) {
			deliveredSet = new Set<string>();
			this.deliveredEnvelopeIdsByAgent.set(recipientId, deliveredSet);
		}
		if (deliveredSet.has(key)) return "skipped";

		// 1. If recipient is currently parked in evo_await / await_agents, enqueue and wake immediately!
		const waiters = this.incomingWaiters.get(recipientId);
		if (waiters && waiters.size > 0) {
			const q = this.unreadInbox.get(recipientId) ?? [];
			if (!q.some((item) => this.envelopeKey(item) === key)) q.push(env);
			this.unreadInbox.set(recipientId, q);
			for (const wake of [...waiters]) wake();
			return "await_wakeup";
		}

		// 2. If recipient runs on a native-steer driver (e.g. Codex / Pi) and is actively executing, push native steer directly.
		const active = this.activeHandles.get(recipientId);
		if (active && !active.isParked && active.handle.selection.driver.capabilities.supportsSteer && active.handle.steer) {
			deliveredSet.add(key);
			if (env.kind === "mention") {
				this.bus.emit(
					this.runId,
					"board.delivered",
					{ postId: env.post.id, recipientAgentId: recipientId, via: "native_steer" },
					recipientId,
				);
			} else if (env.kind === "dm") {
				this.bus.emit(
					this.runId,
					"dm.delivered",
					{ dmId: env.dm.id, recipientAgentId: recipientId, via: "native_steer" },
					recipientId,
				);
			}
			void active.handle.steer(this.formatNativeSteerLine(env)).catch(() => {});
			return "native_steer";
		}

		// 3. Otherwise queue for zero-KV-invalidation piggyback onto recipient's next tool response!
		const q = this.unreadInbox.get(recipientId) ?? [];
		if (!q.some((item) => this.envelopeKey(item) === key)) q.push(env);
		this.unreadInbox.set(recipientId, q);
		return "mcp_piggyback";
	}

	/**
	 * Deliver an operational live steer to an agent via the OS delivery plane.
	 * Persists ONLY an append-only `agent.steered` event — never writes a BoardPost or DM row.
	 */
	deliverSteer(
		fromAgentId: string,
		targetAgentId: string,
		opts: { steerType: SteerType; body: string; sourcePostId?: string },
	): string {
		const steerId = newId("str");
		const body = opts.body.trim();
		const fromHandle =
			fromAgentId === "human-researcher"
				? "human-researcher"
				: (this.store.get("agents", fromAgentId)?.handle ?? fromAgentId);
		const targetHandle = this.store.get("agents", targetAgentId)?.handle;
		const env: IncomingAgentEnvelope = {
			kind: "steer",
			steerId,
			fromAgentId,
			fromHandle,
			steerType: opts.steerType,
			...(opts.sourcePostId ? { sourcePostId: opts.sourcePostId } : {}),
			body,
			createdAt: Date.now(),
		};
		const route = this.enqueueDelivery(targetAgentId, env);
		const via: "native_steer" | "mcp_piggyback" | "await_wakeup" = route === "skipped" ? "mcp_piggyback" : route;
		this.bus.emit(
			this.runId,
			"agent.steered",
			{
				steerId,
				fromAgentId,
				fromHandle,
				targetAgentId,
				targetHandle,
				steerType: opts.steerType,
				...(opts.sourcePostId ? { sourcePostId: opts.sourcePostId } : {}),
				body,
				via,
			},
			targetAgentId,
		);
		if (opts.sourcePostId) {
			this.bus.emit(
				this.runId,
				"board.delivered",
				{ postId: opts.sourcePostId, recipientAgentId: targetAgentId, via },
				targetAgentId,
			);
		}
		return steerId;
	}

	drainIncomingMessages(
		agentId: string,
		via: "mcp_piggyback" | "await_wakeup" | "native_steer" = "mcp_piggyback",
	): IncomingAgentEnvelope[] {
		const queued = this.unreadInbox.get(agentId);
		if (!queued?.length) return [];
		this.unreadInbox.delete(agentId);
		let deliveredSet = this.deliveredEnvelopeIdsByAgent.get(agentId);
		if (!deliveredSet) {
			deliveredSet = new Set<string>();
			this.deliveredEnvelopeIdsByAgent.set(agentId, deliveredSet);
		}
		const fresh: IncomingAgentEnvelope[] = [];
		const readDmIds: string[] = [];
		for (const env of queued) {
			const key = this.envelopeKey(env);
			if (deliveredSet.has(key)) continue;
			deliveredSet.add(key);
			fresh.push(env);
			if (env.kind === "mention") {
				this.bus.emit(
					this.runId,
					"board.delivered",
					{ postId: env.post.id, recipientAgentId: agentId, via },
					agentId,
				);
			} else if (env.kind === "dm") {
				this.bus.emit(
					this.runId,
					"dm.delivered",
					{ dmId: env.dm.id, recipientAgentId: agentId, via },
					agentId,
				);
				if (via === "await_wakeup") readDmIds.push(env.dm.id);
			}
		}
		if (readDmIds.length) {
			this.store.markDirectMessagesRead?.(readDmIds, agentId);
			this.bus.emit(this.runId, "dm.read", { dmIds: readDmIds, readerAgentId: agentId }, agentId);
		}
		return fresh;
	}

	waitForIncomingMessage(agentId: string, signal?: AbortSignal): Promise<IncomingAgentEnvelope[]> {
		const existing = this.unreadInbox.get(agentId);
		if (existing && existing.length > 0) {
			return Promise.resolve(this.drainIncomingMessages(agentId, "await_wakeup"));
		}
		if (signal?.aborted) {
			return Promise.resolve([]);
		}
		return new Promise<IncomingAgentEnvelope[]>((resolve) => {
			let settled = false;
			let waiters = this.incomingWaiters.get(agentId);
			if (!waiters) {
				waiters = new Set<() => void>();
				this.incomingWaiters.set(agentId, waiters);
			}
			const finish = (drain: boolean) => {
				if (settled) return;
				settled = true;
				waiters!.delete(onWake);
				if (waiters!.size === 0) this.incomingWaiters.delete(agentId);
				signal?.removeEventListener("abort", onAbort);
				resolve(drain ? this.drainIncomingMessages(agentId, "await_wakeup") : []);
			};
			const onWake = () => finish(true);
			const onAbort = () => finish(false);
			waiters.add(onWake);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private formatIncomingMessagesFooter(envelopes: readonly IncomingAgentEnvelope[]): string {
		if (!envelopes.length) return "";
		const hasDm = envelopes.some((e) => e.kind === "dm");
		const hasMention = envelopes.some((e) => e.kind === "mention");
		const lines = envelopes.map((env) => {
			switch (env.kind) {
				case "dm": {
					const who = env.dm.fromHandle ?? env.dm.fromAgentId;
					return `- [${env.dm.id}] Private DM from @${who}: ${env.dm.body.slice(0, 600)}`;
				}
				case "mention": {
					const who = env.post.authorHandle ?? env.post.authorAgentId;
					const chan = env.post.channel ?? "swarm";
					return `- [${env.post.id}] @mention in #${chan} from @${who} (topic=${env.post.topic}): ${env.post.body.slice(0, 600)}`;
				}
				case "steer": {
					const who = env.fromHandle ?? env.fromAgentId;
					const ref = env.sourcePostId ? ` (ref ${env.sourcePostId})` : "";
					return `- [${env.steerId}] Steer (${env.steerType}) from @${who}${ref}: ${env.body.slice(0, 600)}`;
				}
				default:
					return assertNever(env, "Unhandled IncomingAgentEnvelope");
			}
		});
		const hints: string[] = [];
		if (hasDm) hints.push('reply privately via dm_send(reply_to="<dmId>", text="...")');
		if (hasMention) hints.push('reply on board via board_post(reply_to="<postId>", text="...")');
		const hintStr = hints.length ? ` — ${hints.join(" | ")}` : "";
		return `\n\n---\n[Incoming Updates (${envelopes.length})${hintStr}]\n${lines.join("\n")}`;
	}

	private wrapToolsWithInboxPiggyback(agentId: string, tools: ToolDefinition[]): ToolDefinition[] {
		return tools.map((tool) => ({
			...tool,
			execute: async (args, ctx) => {
				const out = await tool.execute(args, ctx);
				// `evo_await` and `await_agents` drain and format wakeup messages directly when waking early;
				// any remaining unread messages still piggyback cleanly onto the response.
				let result = out;
				const unread = this.drainIncomingMessages(agentId, "mcp_piggyback");
				if (unread.length) {
					const footer = this.formatIncomingMessagesFooter(unread);
					const notificationBytes = Buffer.byteLength(footer);
					const piggybackPostIds = unread
						.filter((env): env is Extract<IncomingAgentEnvelope, { kind: "mention" }> => env.kind === "mention")
						.map((env) => env.post.id);
					if (this.pushLedger && piggybackPostIds.length) {
						this.pushLedger.markSeen(agentId, piggybackPostIds);
					}
					const prevData = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : {};
					const prevReturned = Array.isArray(prevData.returnedPostIds)
						? (prevData.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string")
						: undefined;
					const mergedReturned =
						piggybackPostIds.length > 0
							? [...new Set([...(prevReturned ?? []), ...piggybackPostIds])]
							: prevReturned;
					result = {
						...result,
						text: `${result.text}${footer}`,
						data: {
							...prevData,
							notificationBytes,
							...(mergedReturned !== undefined ? { returnedPostIds: mergedReturned } : {}),
						},
					};
				}
				if (this.pushLedger) {
					result = this.pushLedger.appendMcpPiggyback(agentId, tool.name, result);
				}
				return result;
			},
		}));
	}

	private activeElapsedMs(): number {
		const liveWaitPause = this.waitPausedSinceMs !== undefined ? Math.max(0, Date.now() - this.waitPausedSinceMs) : 0;
		return Math.max(0, Date.now() - this.startedAt - this.totalWaitPausedMs - liveWaitPause);
	}

	pollControl(): { readonly state: RunControlStatus; readonly newSteeringNotes: readonly string[]; readonly boundOverride?: BoundOverride } {
		return this.control.poll();
	}

	waitIfPaused(signal?: AbortSignal): Promise<"running" | "coalescing" | "aborted"> {
		return this.control.waitIfPaused(signal ?? this.workAbort.signal);
	}

	requestCoalesce(reason?: string): void {
		this.control.enqueueLocal({ type: "coalesce", reason: reason ?? "Coalesce requested by OS" }, "os");
	}

	activeSteeringNotes(): readonly string[] {
		return this.control.activeSteeringNotes();
	}

	get closeoutSignal(): AbortSignal {
		return this.closeoutAbort.signal;
	}

	static async create(cfg: SwarmOsConfig): Promise<SwarmOS> {
		const runId = cfg.runId ?? newId("run");
		const redactor = new Redactor();
		const bus = new EventBus(cfg.store, redactor);
		const mcp = await McpBusServer.start(bus);
		return new SwarmOS(cfg, runId, bus, mcp);
	}

	run(): Run {
		return structuredClone(this.currentRun);
	}

	isInCloseoutReserve(): boolean {
		if (this.currentRun.status === "closing" || this.control.status === "coalescing") return true;
		const { budget, spent } = this.currentRun;
		if (budget.tokens && budget.tokens > 0) {
			const remaining = 1 - (spent.tokens ?? 0) / budget.tokens;
			if (remaining <= this.reservePct) return true;
		}
		if (budget.usd && budget.usd > 0) {
			const remaining = 1 - (spent.usd ?? 0) / budget.usd;
			if (remaining <= this.reservePct) return true;
		}
		if (this.activeSeconds && this.activeSeconds > 0) {
			const remaining = 1 - this.activeElapsedMs() / (this.activeSeconds * 1000);
			if (remaining <= this.reservePct) return true;
		}
		if (this.wallSeconds && this.wallSeconds > 0) {
			const wallElapsedMs = Math.max(0, Date.now() - this.startedAt - this.control.totalPausedMs);
			const remaining = 1 - wallElapsedMs / (this.wallSeconds * 1000);
			if (remaining <= this.reservePct) return true;
		}
		return false;
	}

	remainingWallMs(): number | undefined {
		if (!this.wallSeconds || this.wallSeconds <= 0) return undefined;
		const wallElapsedMs = Math.max(0, Date.now() - this.startedAt - this.control.totalPausedMs);
		return Math.max(0, Math.floor(this.wallSeconds * 1000 - wallElapsedMs));
	}

	remainingActiveMs(): number | undefined {
		if (!this.activeSeconds || this.activeSeconds <= 0) return undefined;
		return Math.max(0, Math.floor(this.activeSeconds * 1000 - this.activeElapsedMs()));
	}

	totalWaitedMs(): number {
		return this.totalProviderWaitedMs;
	}

	createTask(input: {
		title: string;
		description: string;
		role?: Role;
		dependsOn?: string[];
		ownedPaths?: string[];
		acceptanceCriteria?: string[];
		priority?: number;
		createdBy: string;
	}): TaskRecord {
		const now = Date.now();
		const task: TaskRecord = {
			id: newId("tsk"),
			runId: this.runId,
			title: input.title,
			description: input.description,
			role: input.role ?? "worker",
			status: "open",
			dependsOn: input.dependsOn ?? [],
			fencingToken: 0,
			ownedPaths: input.ownedPaths?.length ? input.ownedPaths : undefined,
			acceptanceCriteria: input.acceptanceCriteria?.length ? input.acceptanceCriteria : undefined,
			priority: input.priority ?? 0,
			createdBy: input.createdBy,
			createdAt: now,
			updatedAt: now,
		};
		this.bus.save("tasks", task, input.createdBy);
		this.bus.emit(this.runId, "task.created", { taskId: task.id, title: task.title, dependsOn: task.dependsOn }, input.createdBy);
		if (!task.dependsOn.length) {
			this.bus.emit(this.runId, "task.ready", { taskId: task.id, title: task.title }, input.createdBy);
		}
		return task;
	}

	readyTasks(): TaskRecord[] {
		const tasks = this.store.list("tasks", { runId: this.runId });
		const doneIds = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
		const now = Date.now();
		return tasks
			.filter((t) => {
				const openOrExpired = t.status === "open" || (t.status === "claimed" && t.leaseExpiresAt <= now);
				return openOrExpired && t.dependsOn.every((dep) => doneIds.has(dep));
			})
			.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.createdAt - b.createdAt);
	}

	nominate(findingId: string, revision?: number, auto = false): void {
		const finding = this.store.get("findings", findingId);
		if (!finding || finding.runId !== this.runId) throw new Error(`Finding ${findingId} not found in run ${this.runId}`);
		const rev = revision ?? finding.submissions.at(-1)?.revision ?? 1;
		const sub = finding.submissions.find((s) => s.revision === rev);
		const { next } = transitionRun(this.currentRun, { type: "nominate", findingId, revision: rev, now: Date.now() });
		this.currentRun = next;
		this.bus.save("runs", this.currentRun);
		this.bus.emit(this.runId, "run.nominated", {
			findingId,
			revision: rev,
			auto,
			artifactSha256: sub?.artifactSha256,
		});
	}

	fieldGuideSnapshot(): string {
		return this.fieldGuideState.status === "enabled" ? this.fieldGuideState.snapshot : "";
	}

	setFieldGuideEnabled(enabled: boolean): void {
		if (!enabled) {
			if (this.fieldGuideState.status === "enabled") {
				this.fieldGuideState = {
					status: "disabled",
					cachedProbe: this.fieldGuideState.baseEnvProbe,
					wave: this.fieldGuideState.wave,
				};
			}
			return;
		}
		if (this.fieldGuideState.status === "disabled") {
			const baseEnvProbe =
				this.fieldGuideState.cachedProbe ??
				probeWorkspaceEnvironment(this.worktrees.repoRoot, this.worktrees.baseSha);
			const snapshot = enforceLineBudget(baseEnvProbe, this.fieldGuideMaxLines);
			writeFieldGuideFile(this.fieldGuidePath, snapshot);
			this.fieldGuideState = {
				status: "enabled",
				baseEnvProbe,
				wave: this.fieldGuideState.wave,
				snapshot,
			};
		}
	}

	async consolidateFieldGuide(opts: { mode?: "deterministic" | "llm" } = {}): Promise<{ lines: number; bytes: number; path: string }> {
		if (this.fieldGuideState.status === "disabled") {
			return { lines: 0, bytes: 0, path: this.fieldGuidePath };
		}
		const baseEnvProbe = this.fieldGuideState.baseEnvProbe;
		const nextWave = this.fieldGuideState.wave + 1;
		this.fieldGuideState = { ...this.fieldGuideState, wave: nextWave };
		const mode = opts.mode ?? "deterministic";
		let markdown = buildDeterministicFieldGuide({
			runId: this.runId,
			runDir: this.runDir,
			baseProbe: baseEnvProbe,
			store: this.store,
			wave: nextWave,
			maxLines: this.fieldGuideMaxLines,
		});

		if (mode === "llm" && !this.workAbort.signal.aborted && !this.isInCloseoutReserve()) {
			try {
				const consolidator = await this.spawnWorker({
					role: "explorer",
					handle: "dreamer",
					workspace: this.worktrees.trunkPath,
					readOnly: true,
					canSpawn: false,
					maxTier: "sidekick",
					maxTurns: 1,
					toolScope: {
						board: "none",
						artifacts: false,
						findings: false,
						tasks: false,
						nominate: false,
						scheduler: "never",
						skills: false,
						sidekick: false,
						codeMode: false,
						includeWorkspaceTools: false,
					},
					systemPrompt: [
						`You are a wave-boundary Field Guide consolidator. Rewrite the draft Field Guide into <= ${this.fieldGuideMaxLines} crisp markdown lines.`,
						"Keep build/test commands, verified wins, non-obvious invariants, and failed approaches to avoid. Drop stale or redundant lines. Output ONLY markdown.",
					].join("\n"),
				});
				try {
					const res = await consolidator.runTurn(`Draft Field Guide (Wave ${nextWave}):\n\n${markdown}`, {
						signal: this.workAbort.signal,
					});
					if (res.status === "completed" && res.finalText.trim().length > 20) {
						markdown = enforceLineBudget(res.finalText, this.fieldGuideMaxLines);
					}
				} finally {
					await consolidator.close();
				}
			} catch {
				// Fall back gracefully to deterministic consolidation.
			}
		}

		if (this.fieldGuideState.status === "enabled") {
			this.fieldGuideState = {
				status: "enabled",
				baseEnvProbe,
				wave: nextWave,
				snapshot: markdown,
			};
		}
		const { lines, bytes } = writeFieldGuideFile(this.fieldGuidePath, markdown);
		// Mirror to active worktrees on disk (without mutating live workers' KV system prompts).
		for (const active of this.activeHandles.values()) {
			mirrorFieldGuideToWorktree(active.workspace, markdown);
		}
		this.bus.emit(this.runId, "field_guide.updated", {
			lines,
			bytes,
			mode,
			path: this.fieldGuidePath,
			wave: nextWave,
		});
		return { lines, bytes, path: this.fieldGuidePath };
	}

	private hasNonDefaultComputePools(): boolean {
		const pools = this.scheduler.pools();
		return pools.length > 1 || pools.some((p) => p.name !== "cpu" || p.unit !== "cpu_seconds");
	}

	defaultToolsFor(role: Role, opts: ToolScope = {}): ToolDefinition[] {
		const tools: ToolDefinition[] = [];
		const boardMode = opts.board ?? "read-write";
		const dmsMode = this.dmsMode ?? opts.dms ?? (boardMode === "read-write" && !opts.readOnly ? "read-write" : "none");
		const includeUsers = opts.users ?? boardMode !== "none";
		tools.push(
			...swarmRedditTools(this.reddit, {
				boardMode,
				dmsMode,
				includeUsers,
				...(this.pushFeed ? { feedProvider: this.pushFeed } : {}),
				resolveHandle: (id: string) => this.store.get("agents", id)?.handle,
				resolveSubtree: (id: string) => opts.subtreeId ?? this.store.get("agents", id)?.subtreeId,
				defaultChannel: opts.defaultChannel,
				defaultVisibility: opts.defaultPostVisibility ?? (role === "worker" ? ("subtree" as const) : ("global" as const)),
				wrapWait: <T>(agentId: string, fn: () => Promise<T>) => this.withParkedWait(agentId, fn),
			}),
		);

		if (opts.artifacts !== false) {
			tools.push({
				name: "read_artifact",
				description: "Read a byte range from a stored artifact by ID or SHA-256.",
				inputSchema: {
					type: "object",
					properties: {
						artifact_id: { type: "string" },
						offset: { type: "number" },
						limit: { type: "number" },
					},
					required: ["artifact_id"],
				},
				execute: (args) => {
					const page = this.artifacts.read(
						String(args.artifact_id ?? ""),
						typeof args.offset === "number" ? args.offset : 0,
						typeof args.limit === "number" ? args.limit : 4096,
					);
					return {
						text: `[${page.artifactId} bytes ${page.offset}-${page.nextOffset}/${page.totalBytes}${page.eof ? " EOF" : ""}]\n${page.content}`,
					};
				},
			});
		}

		const schedulerMode = opts.scheduler ?? "auto";
		if (schedulerMode === "always" || (schedulerMode === "auto" && this.hasNonDefaultComputePools())) {
			tools.push(...schedulerTools(this.scheduler, { artifacts: this.artifacts }));
		}

		if (!opts.readOnly) {
			if (opts.tasks !== false) {
				tools.push(
					{
						name: "claim_task",
						description: "Atomically lease the next ready task from the shared task queue.",
						inputSchema: {
							type: "object",
							properties: { task_id: { type: "string", description: "Optional specific task ID" } },
						},
						execute: (args, ctx) => {
							const ready = this.readyTasks();
							const target = typeof args.task_id === "string"
								? ready.find((t) => t.id === args.task_id)
								: ready[0];
							if (!target) return { text: "(no ready tasks available)" };
							const claim = this.store.claimTaskLease(this.runId, target.id, ctx.agentId, DEFAULT_LEASE_MS);
							if (!claim.claimed) return { text: claim.reason, isError: true };
							this.bus.emit(
								this.runId,
								"task.claimed",
								{ taskId: claim.task.id, agentId: ctx.agentId, fencingToken: claim.task.fencingToken, leaseExpiresAt: claim.task.leaseExpiresAt },
								ctx.agentId,
							);
							return {
								text: `Claimed ${claim.task.id} (token=${claim.task.fencingToken}): ${claim.task.title}\n${claim.task.description}`,
								data: { taskId: claim.task.id, fencingToken: claim.task.fencingToken },
							};
						},
					},
					{
						name: "complete_task",
						description: "Release a leased task as done or blocked with a concise summary.",
						inputSchema: {
							type: "object",
							properties: {
								task_id: { type: "string" },
								fencing_token: { type: "number" },
								status: { type: "string", enum: ["done", "blocked"] },
								result: { type: "string" },
								finding_id: { type: "string" },
							},
							required: ["task_id", "fencing_token", "status", "result"],
						},
						execute: (args, ctx) => {
							const taskId = String(args.task_id ?? "");
							const token = Number(args.fencing_token);
							const status = args.status === "blocked" ? "blocked" : "done";
							const result = String(args.result ?? "");
							const ok = this.store.releaseTaskLease(taskId, ctx.agentId, token, status, {
								result,
								findingId: typeof args.finding_id === "string" ? args.finding_id : undefined,
							});
							if (!ok) return { text: `Stale or invalid lease for task ${taskId} (token=${token})`, isError: true };
							this.bus.emit(this.runId, "task.status", { taskId, status, result }, ctx.agentId);
							return { text: `Marked ${taskId} ${status}.` };
						},
					},
				);
			}

			if (opts.findings !== false) {
				tools.push({
					name: "report_finding",
					description: "Freeze a SHA-256 snapshot of your workspace and submit a verified finding.",
					inputSchema: {
						type: "object",
						properties: {
							finding_id: { type: "string", description: "Existing finding ID to revise" },
							claim: { type: "string" },
							summary: { type: "string" },
							evidence: { type: "array", items: { type: "string" } },
							level: { type: "string", enum: ["formal_proof", "exact_check", "empirical", "conditional", "hypothesis", "external_acceptance"] },
							scope: { type: "string" },
							score: { type: "number" },
							board_post_id: { type: "string", description: "Optional board post ID to stamp with OS verification badge when accepted" },
							credited_post_ids: {
								type: "array",
								items: { type: "string" },
								description: "Optional peer board post IDs that helped produce this finding (auto-confirmed when accepted)",
							},
						},
						required: ["claim", "summary"],
					},
					execute: async (args, ctx) => {
						if (!ctx.workspace) return { text: "No workspace to snapshot", isError: true };
						const agent = this.store.get("agents", ctx.agentId);
						const finding = await this.trust.submitFinding(
							{
								agentId: ctx.agentId,
								driverId: agent?.driverId,
								taskId: agent?.taskId,
								workspace: ctx.workspace,
								findingId: typeof args.finding_id === "string" ? args.finding_id : undefined,
								claim: String(args.claim ?? ""),
								summary: String(args.summary ?? ""),
								evidence: Array.isArray(args.evidence) ? args.evidence.filter((e): e is string => typeof e === "string") : [],
								level: (typeof args.level === "string" ? args.level : "empirical") as any,
								scope: typeof args.scope === "string" ? args.scope : undefined,
								score: typeof args.score === "number" ? args.score : undefined,
							},
							ctx.signal,
						);
						if (finding.status === "accepted" && typeof args.board_post_id === "string" && args.board_post_id.trim()) {
							try {
								this.board.label(args.board_post_id.trim(), {
									set: {
										"os:verified": "true",
										"os:finding": finding.id,
										...(finding.score !== undefined ? { "os:score": String(finding.score) } : {}),
									},
									actorId: "trust-layer",
									isOsActor: true,
								});
							} catch {
								// Non-fatal: finding verification succeeded even if optional post ID was invalid.
							}
						}
						if (finding.status === "accepted" && Array.isArray(args.credited_post_ids)) {
							for (const rawPid of args.credited_post_ids) {
								if (typeof rawPid !== "string" || !rawPid.trim()) continue;
								try {
									this.reddit.board.react(rawPid.trim(), {
										actorAgentId: ctx.agentId,
										reaction: "confirm",
									});
								} catch {
									// Non-fatal: ignore invalid or self-authored post IDs.
								}
							}
						}
						const lastRound = finding.rounds.at(-1);
						const sub = finding.submissions.at(-1);
						return {
							text: `Finding ${finding.id} rev ${sub?.revision ?? 1}: status=${finding.status} (sha=${sub?.artifactSha256?.slice(0, 12) ?? "none"})\n${lastRound?.message ?? ""}`,
							isError: finding.status === "rejected" || finding.status === "needs_work",
							data: { findingId: finding.id, status: finding.status, revision: sub?.revision },
						};
					},
				});
			}

			if (opts.nominate !== false) {
				tools.push({
					name: "nominate",
					description: "Nominate an accepted finding ID as the final run deliverable.",
					inputSchema: {
						type: "object",
						properties: {
							finding_id: { type: "string" },
							revision: { type: "number" },
						},
						required: ["finding_id"],
					},
					execute: (args) => {
						this.nominate(String(args.finding_id ?? ""), typeof args.revision === "number" ? args.revision : undefined, false);
						return { text: `Nominated ${String(args.finding_id)} as final deliverable.` };
					},
				});
			}
		}

		// Strict 2-role binary spawning/recursion invariant:
		// - `role === "worker"`: spawning is strictly OFF.
		// - non-worker roles: EITHER spawning is off entirely, OR topology recursion (`spawn_topology`) is allowed!
		if (role !== "worker" && Boolean(opts.canSpawn || opts.spawnAgents) && opts.spawnTopology === false) {
			throw new Error(
				`Non-recursive spawning is not allowed for role "${role}": either disable spawning completely or allow topology recursion (spawnTopology: true).`,
			);
		}
		const allowRecursiveSpawn = role !== "worker" && Boolean(opts.spawnAgents);
		const allowSpawnTopology = role !== "worker" && Boolean(opts.canSpawn || opts.spawnAgents || opts.spawnTopology);
		if (opts.canSpawn && role !== "worker") {
			tools.push({
				name: "spawn_task",
				description: "Queue an asynchronous sub-task for a leaf worker (returns task ID immediately).",
				inputSchema: {
					type: "object",
					properties: {
						title: { type: "string" },
						description: { type: "string" },
						depends_on: { type: "array", items: { type: "string" } },
					},
					required: ["title", "description"],
				},
				execute: (args, ctx) => {
					const task = this.createTask({
						title: String(args.title ?? "subtask"),
						description: String(args.description ?? ""),
						dependsOn: Array.isArray(args.depends_on) ? args.depends_on.filter((d): d is string => typeof d === "string") : [],
						createdBy: ctx.agentId,
					});
					return { text: `Queued task ${task.id}: ${task.title}`, data: { taskId: task.id } };
				},
			});
		}

		if (allowRecursiveSpawn) {
			tools.push(
				{
					name: "spawn_agents",
					description:
						"Spawn one or more child Planners (recursive search-tree managers with Board write + spawn access) and/or leaf Workers (non-spawning executors in isolated git worktrees) in parallel. Returns agent IDs immediately so you can launch waves concurrently or back-to-back.",
					inputSchema: {
						type: "object",
						properties: {
							agents: {
								type: "array",
								items: {
									type: "object",
									properties: {
										role: { type: "string", enum: ["planner", "worker"] },
										handle: { type: "string", description: "Optional readable handle (e.g. 'planner-perf', 'worker-wal')" },
										prompt: { type: "string", description: "Concrete assignment or search-space subtree prompt" },
										base_ref: { type: "string", description: "Optional git branch/SHA to branch this child's worktree from" },
										owned_paths: { type: "array", items: { type: "string" }, description: "Optional owned path hints" },
										effort: {
											type: "string",
											enum: ["low", "medium", "high", "xhigh", "max"],
											description: "Optional reasoning effort level for this child (e.g. 'low'/'medium' for fast scouting/reading, 'high'/'xhigh' for hard debugging/synthesis; auto-clamped to the picked model's supported range).",
										},
									},
									required: ["role", "prompt"],
								},
							},
						},
						required: ["agents"],
					},
					execute: async (args, ctx) => {
						if (this.workAbort.signal.aborted || this.isInCloseoutReserve()) {
							return { text: "Cannot spawn new agents during closeout reserve or after abort.", isError: true };
						}
						const rawSpecs = Array.isArray(args.agents) ? args.agents : [];
						if (!rawSpecs.length) {
							return { text: "agents array must contain at least one agent spec.", isError: true };
						}
						const parentRecord = this.store.get("agents", ctx.agentId);
						const parentDepth = parentRecord?.depth ?? 0;
						const parentSubtree = parentRecord?.subtreeId ?? parentRecord?.id ?? ctx.agentId;
						const spawnedMeta: Array<{ agentId: string; role: string; handle: string; subtreeId: string }> = [];

						for (let i = 0; i < rawSpecs.length; i++) {
							const item = rawSpecs[i] as Record<string, unknown>;
							const childRole: Role = item.role === "planner" ? "planner" : "worker";
							const childPrompt = String(item.prompt ?? "").trim();
							if (!childPrompt) continue;
							const childHandle = typeof item.handle === "string" && item.handle.trim()
								? item.handle.trim()
								: `${childRole}-d${parentDepth + 1}-${i + 1}`;
							const baseRef = typeof item.base_ref === "string" && item.base_ref.trim() ? item.base_ref.trim() : undefined;
							const rawEffort = typeof item.effort === "string" ? item.effort.trim().toLowerCase() : undefined;
							const childEffort: ReasoningEffort | undefined =
								rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" || rawEffort === "xhigh" || rawEffort === "max"
									? rawEffort
									: undefined;
							const ownedPaths = Array.isArray(item.owned_paths)
								? item.owned_paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
								: [];
							const childSubtree = childRole === "planner" ? `${parentSubtree}/${childHandle}` : parentSubtree;

							const childAbort = new AbortController();
							type SpawnedChildPhase =
								| { readonly status: "spawning"; readonly cancelRequested: boolean; readonly pendingSteers: string[] }
								| { readonly status: "running"; readonly handle: WorkerHandle }
								| { readonly status: "settled" };
							let childPhase: SpawnedChildPhase = { status: "spawning", cancelRequested: false, pendingSteers: [] };
							const childIdPlaceholder = newId("agt");
							let resolvedAgentId = childIdPlaceholder;

							const childPromise = (async (): Promise<SpawnedChildOutcome> => {
								const sharedChildReq = {
									handle: childHandle,
									parentAgentId: ctx.agentId,
									subtreeId: childSubtree,
									depth: parentDepth + 1,
									baseRef,
									taskBrief: childPrompt,
									...(ownedPaths.length ? { ownedPaths } : {}),
									...(childEffort ? { effort: childEffort } : {}),
									passiveSnapshotOnExit: true,
									cacheKeyPrefix: `${this.runId}:recursive-${childRole}`,
								};
								const sharedChildScope = {
									board: "read-write" as const,
									artifacts: true,
									findings: true,
									tasks: false,
									nominate: false,
									scheduler: "auto" as const,
									passiveSnapshotOnExit: true,
									subtreeId: childSubtree,
								};
								const allowedChildTopos = this.resolveAllowedSpawnTopologies(opts.allowedSpawnTopologies);
								const childSubTopoHint =
									allowedChildTopos.length === 1 && allowedChildTopos[0] === "adaptive"
										? "or launch a recursive `adaptive` sub-topology via `spawn_topology(topology='adaptive', goal=...)` (which automatically chooses the best delegate topology for the sub-goal)."
										: allowedChildTopos.length === 1
											? `or launch a recursive \`${allowedChildTopos[0]}\` sub-topology via \`spawn_topology(topology='${allowedChildTopos[0]}', goal=...)\`.`
											: "or compose a nested sub-topology via `spawn_topology`.";
								const dmAllowed = this.dmsMode !== "none";
								const pushLedgerNote =
									this.boardPushMode === "push-ledger"
										? "Automatic Push-Ledger notifications are active: the OS periodically delivers unread `[Swarm Ledger Update]` digests of `@mentions`, replies to your threads, and new `#swarm`/`#team` posts. Avoid redundant empty `board_search` polls; react to pushed updates and use `board_visit(\"<id>\")` when you need full details."
										: this.boardPushMode === "jev-feed"
											? "Personalized Jev Swarm Feed (`board_feed`) is active: the OS scores new board posts for relevance to your active work and queues only pertinent items into your personal pop-on-read feed. Urgent blockers/`@mentions` are pushed immediately, and you will be nudged when relevant updates accumulate. Call `board_feed()` to pop & read your curated feed, avoid redundant empty `board_search` polls, and use `board_visit(\"<id>\")` for full thread details."
											: undefined;
								const child = childRole === "planner"
									? await this.spawnWorker({
										...sharedChildReq,
										role: "planner",
										canSpawn: true,
										toolScope: {
											...sharedChildScope,
											canSpawn: true,
											spawnAgents: true,
											spawnTopology: true,
											allowedSpawnTopologies: allowedChildTopos,
											defaultChannel: "swarm",
											defaultPostVisibility: "global",
										},
										systemPrompt: [
											"You are a recursive Planner managing a search subtree in an isolated git worktree.",
											`You may solve directly, spawn parallel or sequential child Planners/Workers via \`spawn_agents\` (optionally setting per-child \`effort\`: low/medium/high/xhigh) + \`await_agents\`, ${childSubTopoHint}`,
											dmAllowed
												? "Use Swarm Reddit (`board_post` with flair `kind`, `board_react`, `board_edit`, `board_search`, `board_visit`, `board_wait`, `swarm_users`, and private `dm_send`/`dm_inbox`): crosspost verified child discoveries from `#team-<subtree>` up to `#swarm` via `board_post(quote_post_id=..., channel='swarm')`, and mark debunked claims `outdated: true` via `board_edit`."
												: "Use Swarm Reddit (`board_post` with flair `kind`, `board_react`, `board_edit`, `board_search`, `board_visit`, `board_wait`, `swarm_users`): crosspost verified child discoveries from `#team-<subtree>` up to `#swarm` via `board_post(quote_post_id=..., channel='swarm')`, and mark debunked claims `outdated: true` via `board_edit`.",
											...(pushLedgerNote ? [pushLedgerNote] : []),
										].join("\n"),
									})
									: await this.spawnWorker({
										...sharedChildReq,
										role: "worker",
										canSpawn: false,
										toolScope: {
											...sharedChildScope,
											canSpawn: false,
											spawnAgents: false,
											spawnTopology: false,
											defaultChannel: `team-${childSubtree}`,
											defaultPostVisibility: "subtree",
										},
										systemPrompt: [
											"You are a focused leaf Worker in an isolated git worktree (cannot spawn sub-agents).",
											dmAllowed
												? "Implement and verify your assigned task cleanly. Share insights/blockers/dead-ends on your team channel via `board_post` (with flair `kind`), use `board_react` to endorse helpful peer posts, `swarm_users` to inspect teammates, and `dm_send`/`dm_inbox` for private 1:1 questions away from the board."
												: "Implement and verify your assigned task cleanly. Share insights/blockers/dead-ends on your team channel or `#swarm` via `board_post` (with flair `kind`), use `board_react` to endorse helpful peer posts, and `board_search`/`board_visit` to stay aligned with teammates.",
											...(pushLedgerNote ? [pushLedgerNote] : []),
										].join("\n"),
									});
								resolvedAgentId = child.agent.id;
								const entry = this.spawnedChildren.get(childIdPlaceholder);
								if (entry && resolvedAgentId !== childIdPlaceholder) {
									entry.agentId = resolvedAgentId;
									this.spawnedChildren.set(resolvedAgentId, entry);
									this.spawnedChildren.delete(childIdPlaceholder);
								}
								try {
									if ((childPhase.status === "spawning" && childPhase.cancelRequested) || childAbort.signal.aborted) {
										return {
											agentId: child.agent.id,
											handle: child.agent.handle,
											role: childRole,
											status: "interrupted",
											branch: child.branch,
											summary: `Child ${child.agent.handle} cancelled before first turn.`,
										};
									}
									const queuedSteers = childPhase.status === "spawning" ? childPhase.pendingSteers : [];
									childPhase = { status: "running", handle: child };
									const pulse = this.board.digest(this.runId, { subtreeId: childSubtree });
									const pathHint = ownedPaths.length ? `\nOwned paths: ${ownedPaths.join(", ")}` : "";
									const steerHint = queuedSteers.length
										? `\n\nParent steering updates received before start:\n${queuedSteers.map((s) => `- ${s}`).join("\n")}`
										: "";
									const fullPrompt = `${pulse}\n\n${childPrompt}${pathHint}${steerHint}`;
									const combined = AbortSignal.any([this.workAbort.signal, childAbort.signal]);
									const turnRes = await child.runTurn(fullPrompt, { signal: combined });
									const wipSha = turnRes.workspaceSnapshot?.wipSha ?? this.worktrees.commitWip(child.workspace, `${child.agent.handle}: child work`);
									const headSha = turnRes.workspaceSnapshot?.headSha ?? this.worktrees.headSha(child.workspace);
									const bestChildFinding = this.store
										.list("findings", { runId: this.runId })
										.filter((f) => f.authorAgentId === child.agent.id)
										.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))[0];
									const summary = turnRes.finalText.slice(0, 800) || `Child ${child.agent.handle} finished (${turnRes.status}).`;
									if (turnRes.status === "failed" || turnRes.status === "rate_limited") {
										return {
											agentId: child.agent.id,
											handle: child.agent.handle,
											role: childRole,
											status: turnRes.status,
											branch: child.branch,
											summary,
										};
									}
									return {
										agentId: child.agent.id,
										handle: child.agent.handle,
										role: childRole,
										status: turnRes.status,
										branch: child.branch,
										commitSha: wipSha ?? headSha,
										score: bestChildFinding?.score,
										summary,
									};
								} catch (err) {
									return {
										agentId: resolvedAgentId,
										handle: childHandle,
										role: childRole,
										status: "failed",
										branch: child.branch,
										summary: err instanceof Error ? err.message : String(err),
									};
								} finally {
									childPhase = { status: "settled" };
									await child.close().catch(() => {});
								}
							})();

							this.spawnedChildren.set(childIdPlaceholder, {
								agentId: childIdPlaceholder,
								parentAgentId: ctx.agentId,
								role: childRole,
								handle: childHandle,
								subtreeId: childSubtree,
								kind: "agent",
								promise: childPromise,
								cancel: () => {
									switch (childPhase.status) {
										case "spawning":
											childPhase = { status: "spawning", cancelRequested: true, pendingSteers: [] };
											childAbort.abort(new Error(`Cancelled by parent ${ctx.agentId}`));
											break;
										case "running":
											childAbort.abort(new Error(`Cancelled by parent ${ctx.agentId}`));
											void childPhase.handle.interrupt?.().catch(() => {});
											break;
										case "settled":
											break;
										default:
											assertNever(childPhase, "Unhandled SpawnedChildPhase");
									}
								},
								steer: async (msg: string) => {
									switch (childPhase.status) {
										case "spawning":
											if (!childPhase.cancelRequested) childPhase.pendingSteers.push(msg);
											break;
										case "running":
											this.deliverSteer(ctx.agentId, childPhase.handle.agent.id, { steerType: "parent", body: msg });
											break;
										case "settled":
											break;
										default:
											assertNever(childPhase, "Unhandled SpawnedChildPhase");
									}
								},
							});
							spawnedMeta.push({ agentId: childIdPlaceholder, role: childRole, handle: childHandle, subtreeId: childSubtree });
						}

						return {
							text: `Spawned ${spawnedMeta.length} child agent(s): ${spawnedMeta.map((m) => `${m.handle}[${m.role}]=${m.agentId}`).join(", ")}. Call await_agents to collect results.`,
							data: { spawned: spawnedMeta },
						};
					},
				},
			);
		}

		// Always wire parent coordination & lazy observability tools whenever ANY spawning capability is enabled.
		const hasChildControl = role !== "worker" && Boolean(opts.canSpawn || opts.spawnAgents || opts.spawnTopology);
		if (hasChildControl) {
			tools.push(
				{
					name: "await_agents",
					description: "Wait for spawned child Planners/Workers/sub-topologies to finish (mode='all' or 'any'). Immediately wakes if any child sends you a DM or @mention so you can answer questions mid-flight.",
					inputSchema: {
						type: "object",
						properties: {
							agent_ids: { type: "array", items: { type: "string" }, description: "Specific child IDs to await (omit to await all your children)" },
							mode: { type: "string", enum: ["all", "any"], description: "Wait for all or first completed (default 'all')" },
							timeout_seconds: { type: "number", minimum: 1, maximum: 600 },
						},
					},
					execute: async (args, ctx) => {
						const ctrlState = await this.waitIfPaused(ctx.signal);
						if (ctrlState === "coalescing") {
							return { text: "Run is coalescing — wrap up and nominate best verified result." };
						}
						const requestedIds = Array.isArray(args.agent_ids)
							? args.agent_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
							: [];
						const targets = requestedIds.length
							? requestedIds
								.map((id) => this.spawnedChildren.get(id) ?? [...this.spawnedChildren.values()].find((c) => c.agentId === id))
								.filter((c): c is NonNullable<typeof c> => Boolean(c))
							: [...this.spawnedChildren.values()].filter((c) => c.parentAgentId === ctx.agentId);

						if (!targets.length) {
							return { text: "No active spawned children found to await." };
						}
						const mode = args.mode === "any" ? "any" : "all";
						const timeoutMs = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds)
							? Math.max(1_000, Math.floor(args.timeout_seconds * 1_000))
							: undefined;

						type AwaitRaceResult =
							| { readonly kind: "settled"; readonly results: SpawnedChildOutcome[] }
							| { readonly kind: "messages"; readonly envelopes: IncomingAgentEnvelope[] }
							| { readonly kind: "timed_out" };

						const raceAbort = new AbortController();
						const onCtxAbort = () => raceAbort.abort(ctx.signal.reason);
						ctx.signal.addEventListener("abort", onCtxAbort, { once: true });
						let timer: ReturnType<typeof setTimeout> | undefined;

						const outcome = await this.withParkedWait(ctx.agentId, async (): Promise<AwaitRaceResult> => {
							try {
								const childPromise: Promise<AwaitRaceResult> = (
									mode === "any"
										? Promise.race(targets.map((t) => t.promise)).then((r) => [r])
										: Promise.all(targets.map((t) => t.promise))
								).then((results) => ({ kind: "settled", results }));

								const msgPromise: Promise<AwaitRaceResult> = this.waitForIncomingMessage(
									ctx.agentId,
									raceAbort.signal,
								).then((envelopes) =>
									envelopes.length
										? ({ kind: "messages", envelopes } as const)
										: new Promise<AwaitRaceResult>(() => {}),
								);

								const racers: Array<Promise<AwaitRaceResult>> = [childPromise, msgPromise];
								if (timeoutMs) {
									racers.push(
										new Promise<AwaitRaceResult>((resolve) => {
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
						});

						if (outcome.kind === "timed_out") {
							return { text: `await_agents timed out after ${args.timeout_seconds}s while ${targets.length} child(ren) remain running.` };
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
							hints.push("and resume awaiting with await_agents.");
							return {
								text: [
									`Woke early from await_agents due to ${outcome.envelopes.length} incoming update(s) (${targets.length} child(ren) still running):`,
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

						// Remove settled children from active map so repeated `await_agents(mode='any')` calls don't re-return finished slots.
						for (const r of settled) {
							for (const [k, v] of this.spawnedChildren.entries()) {
								if (v.agentId === r.agentId) this.spawnedChildren.delete(k);
							}
						}

						// Surface recent child `#team-<subtree>` channel posts so parent Planners can explicitly crosspost verified wins to `#swarm`.
						const seenChannels = new Set<string>();
						const channelDigestLines: string[] = [];
						for (const r of settled) {
							const ag = this.store.get("agents", r.agentId);
							const sub = r.subtreeId ?? ag?.subtreeId;
							if (!sub) continue;
							const chan = r.boardChannel ?? `team-${sub}`;
							if (seenChannels.has(chan)) continue;
							seenChannels.add(chan);
							const recentPosts = this.board.recentChannelPosts?.(this.runId, chan, { limit: 4 }) ?? [];
							for (const p of recentPosts) {
								channelDigestLines.push(`  - [${p.id}] #${chan} by @${p.authorHandle ?? p.authorAgentId}: ${(p.summary || p.body).slice(0, 140)}`);
							}
						}

						const lines = settled.map(
							(r) =>
								`- ${r.handle} (${r.role}, id=${r.agentId}, status=${r.status}${r.findingId ? `, finding=${r.findingId}` : ""}${r.branch ? `, branch=${r.branch}` : ""}${r.score !== undefined ? `, score=${r.score.toFixed(4)}` : ""}${r.boardChannel ? `, chan=#${r.boardChannel}` : ""}): ${r.summary.slice(0, 320)}`,
						);
						const channelBlock = channelDigestLines.length
							? `\n\nRecent child team-channel posts (crosspost verified wins to #swarm with board_post(quote_post_id=..., channel='swarm')):\n${channelDigestLines.join("\n")}`
							: "";
						const poll = this.pollControl();
						const steerBlock = poll.newSteeringNotes.length
							? `\n\nHuman steering updates:\n${poll.newSteeringNotes.map((s) => `- ${s}`).join("\n")}`
							: "";
						return {
							text: `Collected ${settled.length} child result(s):\n${lines.join("\n")}${channelBlock}${steerBlock}`,
							data: { results: settled },
						};
					},
				},
				{
					name: "steer_or_cancel_agent",
					description: "Redirect (live OS steer via native steer / MCP piggyback without cluttering the message board) or cancel a live child agent, descendant, or sub-topology.",
					inputSchema: {
						type: "object",
						properties: {
							agent_id: { type: "string", description: "Child agent ID, handle, or sub-topology ID" },
							action: { type: "string", enum: ["steer", "cancel"] },
							message: { type: "string", description: "Steering guidance when action='steer'" },
						},
						required: ["agent_id", "action"],
					},
					execute: async (args, ctx) => {
						const id = String(args.agent_id ?? "").trim();
						const target =
							this.spawnedChildren.get(id) ??
							[...this.spawnedChildren.values()].find((c) => c.agentId === id || c.handle === id);
						if (target) {
							if (args.action === "cancel") {
								target.cancel();
								return { text: `Cancelled child ${target.handle} (${target.agentId}).` };
							}
							const msg = String(args.message ?? "").trim();
							if (!msg) return { text: "message is required for action='steer'", isError: true };
							await target.steer(msg);
							return { text: `Steered child ${target.handle} (${target.agentId}) via live OS steer delivery.` };
						}

						// Also support steering/cancelling any live descendant agent (including Evolution leaf workers) by ID or handle!
						const allAgents = this.store.list("agents", { runId: this.runId });
						const matchedAgent = allAgents.find((a) => a.id === id || a.handle === id);
						const active = matchedAgent ? this.activeHandles.get(matchedAgent.id) : undefined;
						if (!matchedAgent || !active) {
							return { text: `Active child/descendant agent not found: ${id}`, isError: true };
						}
						if (args.action === "cancel") {
							active.abort.abort(new Error(`Cancelled by ${ctx.agentId}`));
							void active.handle.interrupt?.().catch(() => {});
							return { text: `Cancelled agent ${matchedAgent.handle} (${matchedAgent.id}).` };
						}
						const msg = String(args.message ?? "").trim();
						if (!msg) return { text: "message is required for action='steer'", isError: true };
						this.deliverSteer(ctx.agentId, matchedAgent.id, { steerType: "parent", body: msg });
						return { text: `Steered agent ${matchedAgent.handle} (${matchedAgent.id}) via live OS steer delivery.` };
					},
				},
				{
					name: "inspect_children",
					description: "Lazily pull a compact live snapshot of your children and nested descendants (status, board channel, worktree path, 1-line diffStat, exec vs wait timing, recent tool calls, findings) without upfront context bloat.",
					inputSchema: {
						type: "object",
						properties: {
							agent_id: { type: "string", description: "Optional specific child agent ID, handle, or sub-topology ID to inspect" },
							include_descendants: { type: "boolean", description: "Include nested grandchildren/sub-topology agents (default true)" },
							include_finished: { type: "boolean", description: "Include completed/stopped children (default true)" },
							recent_tools_limit: { type: "number", minimum: 1, maximum: 10, description: "Number of recent tool calls per agent (default 4)" },
						},
					},
					execute: (args, ctx) => {
						const filterId = typeof args.agent_id === "string" && args.agent_id.trim() ? args.agent_id.trim() : undefined;
						const includeDescendants = args.include_descendants !== false;
						const includeFinished = args.include_finished !== false;
						const toolsLimit = typeof args.recent_tools_limit === "number" && Number.isFinite(args.recent_tools_limit)
							? Math.max(1, Math.min(10, Math.floor(args.recent_tools_limit)))
							: 4;

						const caller = this.store.get("agents", ctx.agentId);
						const callerSubtree = caller?.subtreeId ?? "root";
						const allAgents = this.store.list("agents", { runId: this.runId });
						const allFindings = this.store.list("findings", { runId: this.runId });
						const parentByAgent = new Map<string, string | undefined>();
						for (const ag of allAgents) parentByAgent.set(ag.id, ag.parentAgentId);

						const isDescendantOf = (agentId: string, agSubtree?: string): boolean => {
							if (agentId === ctx.agentId) return false;
							if (parentByAgent.get(agentId) === ctx.agentId) return true;
							if (!includeDescendants) return false;
							let cur = parentByAgent.get(agentId);
							let hops = 0;
							while (cur && hops < 24) {
								if (cur === ctx.agentId) return true;
								cur = parentByAgent.get(cur);
								hops += 1;
							}
							if (callerSubtree === "root") return true;
							return Boolean(agSubtree && (agSubtree === callerSubtree || agSubtree.startsWith(`${callerSubtree}/`)));
						};

						const oneLineStat = (ws?: string): string => {
							if (!ws) return "(no worktree)";
							try {
								const raw = this.worktrees.diffStat(ws, this.worktrees.baseSha).trim();
								if (!raw || raw === "(no changes)" || raw === "(diff unavailable)") return "(no changes)";
								const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
								return lines.at(-1) ?? lines[0] ?? "(no changes)";
							} catch {
								return "(diff unavailable)";
							}
						};

						const now = Date.now();
						const matchingSubTopos = [...this.spawnedChildren.values()].filter((c) => {
							if (c.kind !== "topology") return false;
							if (filterId && c.agentId !== filterId && c.handle !== filterId) return false;
							return c.parentAgentId === ctx.agentId || (includeDescendants && c.subtreeId.startsWith(`${callerSubtree}/`));
						});

						const matchedAgents = allAgents.filter((ag) => {
							if (ag.id === ctx.agentId) return false;
							if (!isDescendantOf(ag.id, ag.subtreeId)) return false;
							if (!includeFinished && ag.status !== "running" && ag.status !== "parked" && ag.status !== "pending") return false;
							if (filterId) {
								const subMatch = matchingSubTopos.some((s) => ag.subtreeId === s.subtreeId || ag.subtreeId?.startsWith(`${s.subtreeId}/`));
								if (ag.id !== filterId && ag.handle !== filterId && !subMatch) return false;
							}
							return true;
						});

						const rows: string[] = [];
						const summaryData: Array<Record<string, unknown>> = [];

						for (const sub of matchingSubTopos) {
							const chan = `team-${sub.subtreeId}`;
							const chanPosts = this.board.recentChannelPosts?.(this.runId, chan, { limit: 20 }) ?? [];
							rows.push(
								`- [sub-topology] ${sub.handle} (id=${sub.agentId}, subtree=${sub.subtreeId}, chan=#${chan} [${chanPosts.length} posts], rootAgent=${sub.rootSubAgentId ?? "spawning"})`,
							);
						}

						for (const ag of matchedAgents) {
							const active = this.activeHandles.get(ag.id);
							const status = active?.isParked ? "parked" : ag.status;
							const chan = ag.boardChannel ?? (ag.subtreeId ? `team-${ag.subtreeId}` : "swarm");
							const chanPosts = this.board.recentChannelPosts?.(this.runId, chan, { limit: 20 }) ?? [];
							const liveParkMs = active?.isParked && active.parkedSinceMs ? Math.max(0, now - active.parkedSinceMs) : 0;
							const liveTurnGrossMs = active?.activeTurnStartedAt ? Math.max(0, now - active.activeTurnStartedAt) : 0;
							const liveExecMs = Math.max(0, liveTurnGrossMs - (active?.currentTurnParkedWaitMs ?? 0) - liveParkMs);
							const execMs = (ag.spent.exec_ms ?? 0) + liveExecMs;
							const provWaitMs = ag.spent.provider_wait_ms ?? 0;
							const parkWaitMs = (ag.spent.parked_wait_ms ?? 0) + liveParkMs;
							const recentTools = (this.recentToolsByAgent.get(ag.id) ?? []).slice(-toolsLimit);
							const toolsStr = recentTools.length
								? recentTools.map((t) => `${t.tool}${t.isError ? "!" : ""}(${Math.round((now - t.ts) / 1000)}s)`).join(", ")
								: "none";
							const agFindings = allFindings.filter((f) => f.authorAgentId === ag.id);
							const acceptedFindings = agFindings.filter((f) => f.status === "accepted");
							const bestF = [...agFindings].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))[0];
							const findingsStr = agFindings.length
								? `${acceptedFindings.length}/${agFindings.length} accepted${bestF ? ` (best=${bestF.id}${bestF.score !== undefined ? `:${bestF.score.toFixed(4)}` : ""})` : ""}`
								: "0";
							const diffStat = oneLineStat(ag.workspace);
							rows.push(
								`- ${ag.handle} (${ag.id}, role=${ag.role}, d=${ag.depth ?? 0}, status=${status}) | chan=#${chan}(${chanPosts.length}) | exec=${(execMs / 1000).toFixed(1)}s wait=${((provWaitMs + parkWaitMs) / 1000).toFixed(1)}s[prov=${(provWaitMs / 1000).toFixed(1)}s,park=${(parkWaitMs / 1000).toFixed(1)}s] | branch=${ag.branch ?? "n/a"} dir=${ag.workspace ?? "n/a"} | ${diffStat} | tools=[${toolsStr}] | findings=${findingsStr}`,
							);
							summaryData.push({
								agentId: ag.id,
								handle: ag.handle,
								role: ag.role,
								depth: ag.depth ?? 0,
								status,
								boardChannel: chan,
								workspace: ag.workspace,
								branch: ag.branch,
								diffStat,
								execMs,
								providerWaitMs: provWaitMs,
								parkedWaitMs: parkWaitMs,
								recentTools: recentTools.map((t) => t.tool),
								findingsCount: agFindings.length,
								acceptedCount: acceptedFindings.length,
								bestFindingId: bestF?.id,
								bestScore: bestF?.score,
							});
						}

						if (!rows.length) {
							return { text: "No matching child or descendant agents found.", data: { children: [] } };
						}
						return {
							text: `Live children/descendants (${rows.length}):\n${rows.join("\n")}`,
							data: { children: summaryData },
						};
					},
				},
			);
		}

		// Universal Composable Topology Recursion: ONLY non-worker roles may spawn nested sub-topologies,
		// and ANY spawning-enabled role is ALWAYS allowed to recurse (binary invariant: spawning off OR recursion on).
		// - In `adaptive` runs, planners may ONLY recurse via `"adaptive"` (which then runs the Meta-Router to choose any delegate topology).
		// - In standalone topologies (e.g. `elastic-phase`, `hierarchy`, `pull-refinery`, `substrate-peers`, `evolution`, `recursive-planners`),
		//   planners self-recurse into the same topology.
		// Zero artificial depth or worker caps — governed organically by run budget & PhysicsConcurrencyGovernor!
		if (allowSpawnTopology) {
			const allowedTopologies = this.resolveAllowedSpawnTopologies(opts.allowedSpawnTopologies);
			const spawnTopologyDesc =
				allowedTopologies.length === 1 && allowedTopologies[0] === "adaptive"
					? "Launch a recursive 'adaptive' sub-topology asynchronously on a scoped sub-goal (shares run budget and concurrency governor; returns an ID you can collect with await_agents). Inside adaptive mode, sub-topologies always recurse via 'adaptive', which automatically selects the best delegate structure ('elastic-phase', 'evolution', 'recursive-planners', 'substrate-peers', 'pull-refinery', or 'hierarchy') for that sub-goal."
					: allowedTopologies.length === 1
						? `Launch a recursive '${allowedTopologies[0]}' sub-topology asynchronously on a scoped sub-goal (shares run budget and concurrency governor; returns an ID you can collect with await_agents).`
						: `Launch a nested swarm sub-topology asynchronously on a scoped sub-goal (shares run budget and concurrency governor; returns an ID you can collect with await_agents). Allowed topologies: ${allowedTopologies.join(", ")}.`;
			tools.push({
				name: "spawn_topology",
				description: spawnTopologyDesc,
				inputSchema: {
					type: "object",
					properties: {
						topology: {
							type: "string",
							enum: [...allowedTopologies],
							description:
								allowedTopologies.length === 1
									? `Recursive sub-topology to run (must be "${allowedTopologies[0]}")`
									: "Registered topology structure to run",
						},
						goal: { type: "string", description: "Scoped sub-goal for this sub-topology" },
						handle: { type: "string", description: "Optional readable handle (e.g. 'sub-evo-kernel')" },
						base_ref: { type: "string", description: "Optional git branch/SHA to branch this sub-topology from" },
						rubric: { type: "string", description: "Optional verification rubric" },
					},
					required: ["topology", "goal"],
				},
				execute: async (args, ctx) => {
					if (this.workAbort.signal.aborted || this.isInCloseoutReserve()) {
						return { text: "Cannot spawn sub-topology during closeout reserve or after abort.", isError: true };
					}
					const rawTopologyName = typeof args.topology === "string" ? args.topology.trim() : "";
					const topologyName = rawTopologyName || (allowedTopologies.length === 1 ? allowedTopologies[0]! : "");
					if (!(TOPOLOGY_NAMES as readonly string[]).includes(topologyName)) {
						return { text: `Unknown topology "${topologyName}". Allowed: ${allowedTopologies.join(", ")}`, isError: true };
					}
					if (!allowedTopologies.includes(topologyName as TopologyName)) {
						const hint =
							allowedTopologies.length === 1 && allowedTopologies[0] === "adaptive"
								? ' In adaptive mode, always launch "adaptive" so the adaptive meta-router selects the best sub-topology for the sub-goal.'
								: ` Only "${allowedTopologies.join('", "')}" may be spawned in this topology.`;
						return {
							text: `spawn_topology rejected: topology "${topologyName}" is not allowed (allowed: ${allowedTopologies.join(", ")}).${hint}`,
							isError: true,
						};
					}
					const subGoal = String(args.goal ?? "").trim();
					if (!subGoal) {
						return { text: "spawn_topology rejected: goal must be non-empty.", isError: true };
					}
					const parentRec = this.store.get("agents", ctx.agentId);
					const parentDepth = parentRec?.depth ?? 0;
					const parentSubtree = parentRec?.subtreeId ?? ctx.agentId;
					const handle = typeof args.handle === "string" && args.handle.trim()
						? args.handle.trim()
						: `sub-${topologyName}-d${parentDepth + 1}`;
					const subId = newId("sub");
					const subtreeId = `${parentSubtree}/${handle}`;
					const baseRef = typeof args.base_ref === "string" && args.base_ref.trim() ? args.base_ref.trim() : undefined;
					const rubric = typeof args.rubric === "string" && args.rubric.trim() ? args.rubric.trim() : undefined;
					const subAbort = new AbortController();
					const combined = AbortSignal.any([this.workAbort.signal, subAbort.signal]);
					const subBoardChannel = `team-${subtreeId}`;

					const subEntry: {
						agentId: string;
						parentAgentId: string;
						role: Role;
						handle: string;
						subtreeId: string;
						kind: "topology";
						rootSubAgentId?: string;
						promise: Promise<SpawnedChildOutcome>;
						cancel: () => void;
						steer: (msg: string) => Promise<void>;
					} = {
						agentId: subId,
						parentAgentId: ctx.agentId,
						role: "planner",
						handle,
						subtreeId,
						kind: "topology",
						promise: Promise.resolve({
							agentId: subId,
							handle,
							role: "planner",
							status: "completed",
							summary: "",
						}),
						cancel: () => subAbort.abort(new Error(`Cancelled sub-topology ${handle} by parent ${ctx.agentId}`)),
						steer: async (msg: string) => {
							if (subEntry.rootSubAgentId) {
								this.deliverSteer(ctx.agentId, subEntry.rootSubAgentId, {
									steerType: "parent",
									body: msg,
								});
							}
						},
					};

					const promise: Promise<SpawnedChildOutcome> = (async () => {
						try {
							const out = await this.runSubTopology({
								parentAgentId: ctx.agentId,
								topology: topologyName,
								goal: subGoal,
								rubric,
								baseRef,
								subtreeId,
								depth: parentDepth + 1,
								allowedTopologies,
								signal: combined,
								onRootAgentSpawned: (rootId) => {
									if (!subEntry.rootSubAgentId) subEntry.rootSubAgentId = rootId;
								},
							});
							if (out.status === "failed") {
								return {
									agentId: subId,
									handle,
									role: "planner",
									status: "failed",
									branch: out.bestBranch,
									subtreeId,
									boardChannel: subBoardChannel,
									findingId: out.nominatedFindingId,
									revision: out.nominatedRevision,
									summary: out.summary.slice(0, 800),
								};
							}
							return {
								agentId: subId,
								handle,
								role: "planner",
								status: out.status === "stopped" ? "interrupted" : "completed",
								branch: out.bestBranch,
								subtreeId,
								boardChannel: subBoardChannel,
								findingId: out.nominatedFindingId,
								revision: out.nominatedRevision,
								score: out.bestScore,
								summary: out.summary.slice(0, 800),
							};
						} catch (err) {
							return {
								agentId: subId,
								handle,
								role: "planner",
								status: "failed",
								subtreeId,
								boardChannel: subBoardChannel,
								summary: err instanceof Error ? err.message : String(err),
							};
						}
					})();
					subEntry.promise = promise;
					this.spawnedChildren.set(subId, subEntry);

					return {
						text: `Launched sub-topology ${handle} (topology=${topologyName}, id=${subId}, depth=${parentDepth + 1}, chan=#${subBoardChannel}). Collect results via await_agents(agent_ids=["${subId}"]) or inspect live via inspect_children.`,
						data: { agentId: subId, handle, topology: topologyName, subtreeId, boardChannel: subBoardChannel, depth: parentDepth + 1 },
					};
				},
			});
		}

		if (opts.skills !== false && this.skills.renderOnDemandCatalog(role, opts.excludeSkills).length > 0) {
			tools.push(loadSkillTool(this.skills, this.bus));
		}

		if (opts.codeMode) {
			tools.push(
				createCodeModeTool({
					runId: this.runId,
					runDir: this.runDir,
					bus: this.bus,
					store: this.store,
					artifacts: this.artifacts,
					worktrees: this.worktrees,
				}),
			);
		}

		const enableSidekick = opts.sidekick ?? (role === "planner" || role === "integrator" || role === "root");
		if (enableSidekick) {
			tools.push({
				name: "delegate_explore",
				description: "Offload a noisy read-only codebase search or targeted inspection to a disposable sidekick worker and receive only the concise answer.",
				inputSchema: {
					type: "object",
					properties: {
						query: { type: "string", description: "Concrete read-only question or lookup to answer from the workspace" },
						paths: { type: "array", items: { type: "string" }, description: "Optional file/directory hints to inspect first" },
						max_turns: { type: "number", minimum: 1, maximum: 6 },
					},
					required: ["query"],
				},
				execute: async (args, ctx) => {
					const query = String(args.query ?? "").trim();
					if (!query) return { text: "query is required", isError: true };
					const paths = Array.isArray(args.paths) ? args.paths.filter((p): p is string => typeof p === "string") : [];
					const maxTurns = Math.min(6, Math.max(1, typeof args.max_turns === "number" ? Math.floor(args.max_turns) : 4));
					const explorer = await this.spawnWorker({
						role: "explorer",
						parentAgentId: ctx.agentId,
						workspace: ctx.workspace ?? this.worktrees.trunkPath,
						readOnly: true,
						canSpawn: false,
						maxTier: "sidekick",
						maxTurns,
						toolScope: {
							board: "read",
							artifacts: true,
							findings: false,
							tasks: false,
							nominate: false,
							scheduler: "never",
							skills: false,
							sidekick: false,
							codeMode: false,
						},
						systemPrompt: "You are a disposable read-only codebase explorer. Answer the query concisely with exact file:line references. Never modify files.",
					});
					try {
						const prompt = [
							`Query: ${query}`,
							...(paths.length ? [`Focus paths: ${paths.join(", ")}`] : []),
							`Return a concise, factual answer with exact file:line citations.`,
						].join("\n");
						const res = await explorer.runTurn(prompt, { signal: ctx.signal });
						const raw = res.finalText || (res.status === "failed" || res.status === "rate_limited" ? res.error : "(no findings)");
						const spilled = spillLargeOutput("delegate_explore", raw, {
							artifacts: this.artifacts,
							createdBy: ctx.agentId,
						});
						return {
							text: spilled.text,
							isError: res.status === "failed" || res.status === "rate_limited",
							data: { explorerAgentId: explorer.agent.id, driverId: explorer.agent.driverId, artifactId: spilled.artifactId },
						};
					} finally {
						await explorer.close();
					}
				},
			});
		}

		if (opts.extendedTools?.length) {
			tools.push(createFrozenDispatcherTool(opts.extendedTools));
		}

		if (opts.includeWorkspaceTools) {
			tools.push(
				...workspaceTools({
					bus: this.bus,
					secrets: this.secrets,
					artifacts: this.artifacts,
					readOnly: opts.readOnly,
					networkOff: this.networkOffWorkers,
					allowDockerSocket: this.allowDockerSocket,
					deniedReadPaths: opts.deniedReadPaths ?? this.runDeniedReadPaths,
					editFormat: opts.editFormat,
				}),
			);
		}

		return tools.sort((a, b) => a.name.localeCompare(b.name));
	}

	private activeTopologyName(): string {
		return this.lifecycle.kind === "executing" ? this.lifecycle.topology : this.currentRun.topology;
	}

	private resolveAllowedSpawnTopologies(explicit?: readonly string[]): readonly TopologyName[] {
		const rootTopo = this.activeTopologyName();
		// In an adaptive run, ALL recursive sub-topology calls MUST go through `adaptive`
		// (which then uses the Meta-Router to route into any delegate topology).
		if (rootTopo === "adaptive") {
			return ["adaptive"];
		}
		if (explicit && explicit.length > 0) {
			const valid = explicit.filter(
				(t): t is TopologyName => t !== "single" && (TOPOLOGY_NAMES as readonly string[]).includes(t),
			);
			if (valid.length > 0) return valid;
		}
		// In any standalone topology (elastic-phase, hierarchy, pull-refinery, substrate-peers,
		// evolution, recursive-planners), planners self-recurse into the same topology.
		if ((TOPOLOGY_NAMES as readonly string[]).includes(rootTopo as TopologyName) && rootTopo !== "single") {
			return [rootTopo as TopologyName];
		}
		return TOPOLOGY_NAMES.filter((t) => t !== "single");
	}

	async runSubTopology(req: {
		parentAgentId: string;
		topology: string;
		goal: string;
		rubric?: string;
		baseRef?: string;
		subtreeId: string;
		depth: number;
		options?: Record<string, unknown>;
		allowedTopologies?: readonly string[];
		signal: AbortSignal;
		onRootAgentSpawned?: (agentId: string) => void;
	}): Promise<TopologyOutcome & { bestBranch?: string; bestScore?: number; subtreeId?: string }> {
		const allowed = this.resolveAllowedSpawnTopologies(req.allowedTopologies);
		if (req.topology === "single" || !allowed.includes(req.topology as TopologyName)) {
			throw new Error(
				`Sub-topology "${req.topology}" is not permitted in "${this.activeTopologyName()}" run (allowed: ${allowed.join(", ")})`,
			);
		}
		const enforcedAllowedTopologies: readonly TopologyName[] | undefined =
			this.activeTopologyName() === "adaptive" || req.topology === "adaptive"
				? ["adaptive"]
				: req.allowedTopologies?.filter((t): t is TopologyName => (TOPOLOGY_NAMES as readonly string[]).includes(t));
		const subAgentIds = new Set<string>();
		let subNomination: { findingId: string; revision: number; auto: boolean } | undefined;
		let rootAgentCaptured = false;
		this.bus.emit(
			this.runId,
			"topology.spawned",
			{
				parentAgentId: req.parentAgentId,
				topology: req.topology,
				subtreeId: req.subtreeId,
				depth: req.depth,
				baseRef: req.baseRef,
				goalPreview: req.goal.slice(0, 200),
			},
			req.parentAgentId,
		);

		const parentOs = this;
		const inheritedDeniedReadPaths = this.activeHandles.get(req.parentAgentId)?.deniedReadPaths ?? [];
		const scopedOs: SwarmOsApi = {
			runId: this.runId,
			runDir: this.runDir,
			subtreeId: req.subtreeId,
			depth: req.depth,
			bus: this.bus,
			store: this.store,
			worktrees: this.worktrees,
			artifacts: this.artifacts,
			reddit: this.reddit,
			dmsMode: this.dmsMode,
			boardPushMode: this.boardPushMode,
			board: this.board,
			scheduler: this.scheduler,
			secrets: this.secrets,
			trust: this.trust,
			router: this.router,
			mcp: this.mcp,
			closeoutSignal: this.closeoutSignal,
			integration: this.integration,
			decisionClient: this.decisionClient,
			controlMode: this.controlMode,
			fieldGuidePath: this.fieldGuidePath,
			setFieldGuideEnabled: (enabled) => this.setFieldGuideEnabled(enabled),
			run: () => this.run(),
			isInCloseoutReserve: () => this.isInCloseoutReserve(),
			remainingWallMs: () => this.remainingWallMs(),
			remainingActiveMs: () => this.remainingActiveMs(),
			totalWaitedMs: () => this.totalWaitedMs(),
			withParkedWait: (agentId, fn) => this.withParkedWait(agentId, fn),
			waitForIncomingMessage: (agentId, sig) => this.waitForIncomingMessage(agentId, sig),
			drainIncomingMessages: (agentId, via) => this.drainIncomingMessages(agentId, via),
			deliverSteer: (fromAgentId, targetAgentId, steerOpts) => this.deliverSteer(fromAgentId, targetAgentId, steerOpts),
			registerFamilyResolver: (resolver) => this.registerFamilyResolver(resolver),
			createTask: (input) => this.createTask(input),
			readyTasks: () => this.readyTasks(),
			defaultToolsFor: (role, opts) =>
				this.defaultToolsFor(role, {
					...(opts ?? {}),
					subtreeId: opts?.subtreeId ?? req.subtreeId,
					defaultChannel: opts?.defaultChannel ?? `team-${req.subtreeId}`,
					...(role !== "worker" && enforcedAllowedTopologies?.length
						? { allowedSpawnTopologies: enforcedAllowedTopologies }
						: {}),
				}),
			spawnWorker: async (spawnReq) => {
				const mergedDenied =
					inheritedDeniedReadPaths.length || spawnReq.deniedReadPaths?.length
						? [...new Set([...inheritedDeniedReadPaths, ...(spawnReq.deniedReadPaths ?? [])])]
						: undefined;
				const scopedToolScope =
					spawnReq.role !== "worker" && enforcedAllowedTopologies?.length
						? { ...(spawnReq.toolScope ?? {}), allowedSpawnTopologies: enforcedAllowedTopologies }
						: spawnReq.toolScope;
				const handle = await parentOs.spawnWorker({
					...spawnReq,
					...(scopedToolScope ? { toolScope: scopedToolScope } : {}),
					parentAgentId: spawnReq.parentAgentId ?? req.parentAgentId,
					subtreeId: spawnReq.subtreeId ?? req.subtreeId,
					depth: spawnReq.depth ?? req.depth,
					baseRef: spawnReq.baseRef ?? req.baseRef,
					...(mergedDenied ? { deniedReadPaths: mergedDenied } : {}),
				} as SpawnWorkerRequest);
				subAgentIds.add(handle.agent.id);
				if (!rootAgentCaptured) {
					rootAgentCaptured = true;
					req.onRootAgentSpawned?.(handle.agent.id);
				}
				return handle;
			},
			// Scoped sub-topology nomination: return the sub-run's winner to its parent instead of overwriting the root run's nomination!
			nominate: (findingId, revision, auto = false) => {
				const finding = parentOs.store.get("findings", findingId);
				if (!finding || finding.runId !== parentOs.runId) {
					throw new Error(`Finding ${findingId} not found in run ${parentOs.runId}`);
				}
				const rev = revision ?? finding.submissions.at(-1)?.revision ?? 1;
				subNomination = { findingId, revision: rev, auto };
			},
			fieldGuideSnapshot: () => this.fieldGuideSnapshot(),
			consolidateFieldGuide: (opts) => this.consolidateFieldGuide(opts),
			pollControl: () => this.pollControl(),
			waitIfPaused: (sig) => this.waitIfPaused(sig),
			requestCoalesce: (reason) => this.requestCoalesce(reason),
			activeSteeringNotes: () => this.activeSteeringNotes(),
			runSubTopology: (nested) =>
				this.runSubTopology({
					...nested,
					...(enforcedAllowedTopologies?.length ? { allowedTopologies: enforcedAllowedTopologies } : {}),
				}),
		};

		const subOptions: Record<string, unknown> = {
			...(req.options ?? {}),
			controlMode: this.controlMode,
		};
		const plugin = createTopology(req.topology, subOptions);
		const outcome = await plugin.run(scopedOs, {
			goal: req.goal,
			rubric: req.rubric,
			signal: req.signal,
			closeoutSignal: this.closeoutAbort.signal,
		});

		const descendantAgentIds = new Set<string>(subAgentIds);
		for (const ag of this.store.list("agents", { runId: this.runId })) {
			if (ag.subtreeId === req.subtreeId || ag.subtreeId?.startsWith(`${req.subtreeId}/`)) {
				descendantAgentIds.add(ag.id);
			}
		}

		const nominatedFindingId = subNomination?.findingId ?? outcome.nominatedFindingId;
		const nominatedRevision = subNomination?.revision ?? outcome.nominatedRevision;
		const nominatedFinding = nominatedFindingId ? this.store.get("findings", nominatedFindingId) : undefined;

		const subFindings = this.store
			.list("findings", { runId: this.runId })
			.filter((f) => descendantAgentIds.has(f.authorAgentId))
			.sort((a, b) => {
				if ((a.status === "accepted") !== (b.status === "accepted")) return a.status === "accepted" ? -1 : 1;
				const scoreDiff = (b.score ?? -Infinity) - (a.score ?? -Infinity);
				if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
				return a.createdAt - b.createdAt;
			});
		const bestFinding = nominatedFinding ?? subFindings[0];
		const bestAgent = bestFinding
			? this.store.get("agents", bestFinding.authorAgentId)
			: [...descendantAgentIds]
				.map((id) => this.store.get("agents", id))
				.find((a) => Boolean(a?.branch));
		const bestBranch = bestAgent?.branch;
		const bestScore = bestFinding?.score;

		this.bus.emit(
			this.runId,
			"topology.completed",
			{
				parentAgentId: req.parentAgentId,
				topology: req.topology,
				subtreeId: req.subtreeId,
				status: outcome.status,
				bestScore,
				branch: bestBranch,
				nominatedFindingId: nominatedFinding?.id ?? bestFinding?.id,
				nominatedRevision: nominatedRevision ?? bestFinding?.submissions.at(-1)?.revision,
			},
			req.parentAgentId,
		);

		const resolvedNomination =
			nominatedFindingId !== undefined
				? { nominatedFindingId, nominatedRevision: nominatedRevision ?? nominatedFinding?.submissions.at(-1)?.revision ?? 1 }
				: bestFinding
					? { nominatedFindingId: bestFinding.id, nominatedRevision: bestFinding.submissions.at(-1)?.revision ?? 1 }
					: {};

		return {
			...outcome,
			...resolvedNomination,
			subtreeId: req.subtreeId,
			...(bestBranch ? { bestBranch } : {}),
			...(bestScore !== undefined ? { bestScore } : {}),
		};
	}

	async spawnWorker(req: SpawnWorkerRequest): Promise<WorkerHandle> {
		if (this.lifecycle.kind === "disposed") {
			throw new Error(`Cannot spawn worker (${req.role}) after SwarmOS has been disposed`);
		}
		const isCloseoutAuthorized = Boolean(
			req.allowDuringCloseout &&
				(req.role === "planner" || req.role === "reviewer" || req.role === "integrator"),
		);
		if (req.allowDuringCloseout && !isCloseoutAuthorized) {
			throw new Error(`Role "${req.role}" is not permitted to spawn with allowDuringCloseout`);
		}
		const lifecycleSignal = isCloseoutAuthorized ? this.closeoutAbort.signal : this.workAbort.signal;

		const pauseGate = await this.waitIfPaused(lifecycleSignal);
		if (
			pauseGate === "coalescing" &&
			!req.readOnly &&
			req.role !== "integrator" &&
			req.role !== "reviewer" &&
			!(isCloseoutAuthorized && req.role === "planner")
		) {
			throw new Error(`Cannot spawn ${req.role}: run is coalescing`);
		}
		const agentId = newId("agt");
		const parentDeniedReadPaths = req.parentAgentId ? (this.activeHandles.get(req.parentAgentId)?.deniedReadPaths ?? []) : [];
		const effectiveDeniedReadPaths = [...new Set([...this.runDeniedReadPaths, ...parentDeniedReadPaths, ...(req.deniedReadPaths ?? [])])];
		const isCriticalPathOrchestrator =
			req.role === "planner" || req.role === "integrator" || req.role === "root";
		const useFastOrchestrator = req.preferFastOrchestrator ?? isCriticalPathOrchestrator;
		const resolveModelForDriver = (driverId: string, allowExplicitReqModel: boolean): string | undefined => {
			if (allowExplicitReqModel && req.model) return req.model;
			const cfg = this.router.getDriverConfig?.(driverId);
			if (useFastOrchestrator && cfg?.orchestratorModel) return cfg.orchestratorModel;
			return undefined;
		};
		const resolveEffortForDriver = (driverId: string, escalateFrom?: ReasoningEffort): ReasoningEffort | undefined => {
			const cfg = this.router.getDriverConfig?.(driverId);
			if (escalateFrom) {
				return escalateReasoningEffort(escalateFrom, cfg?.supportedEfforts);
			}
			const roleDefault = this.effortPolicyByRole?.[req.role];
			const rawEffort = req.effort ?? roleDefault ?? (useFastOrchestrator && cfg?.orchestratorEffort ? cfg.orchestratorEffort : cfg?.effort);
			return clampReasoningEffort(rawEffort, cfg?.supportedEfforts);
		};
		let selection = await this.trackProviderWait(() =>
			this.router.acquireForRole(req.role, {
				preferredDriverId: req.preferredDriverId,
				avoidDrivers: req.avoidDrivers,
				minTier: req.minTier,
				maxTier: req.maxTier,
				requireOutputSchema: req.requireOutputSchema,
				strictCapabilities: req.strictCapabilities,
				preferInProcess: req.preferInProcess ?? (req.role === "planner" || req.role === "reviewer"),
				preferFastOrchestrator: useFastOrchestrator,
				signal: lifecycleSignal,
			}),
		);

		const worktreeHandle = req.workspace
			? undefined
			: this.worktrees.create(agentId, req.baseRef);
		const workspace = req.workspace ?? worktreeHandle!.path;
		const branch = worktreeHandle?.branch;
		const initialBaseHeadSha = this.worktrees.headSha(workspace) ?? req.baseRef ?? this.worktrees.baseSha;

		const assignedTask = req.taskId ? this.store.get("tasks", req.taskId) : undefined;
		const pinnedChecklist = [
			...(this.currentRun.goal.deliverable ? [`Deliverable: ${this.currentRun.goal.deliverable}`] : []),
			...(this.currentRun.goal.rubric ? [`Rubric: ${this.currentRun.goal.rubric}`] : []),
			...(assignedTask?.acceptanceCriteria ?? []),
			...(assignedTask?.ownedPaths?.length ? [`Stay within owned paths: ${assignedTask.ownedPaths.join(", ")}`] : []),
		];

		const effectiveSubtreeId = req.subtreeId ?? req.toolScope?.subtreeId ?? (req.parentAgentId ? this.store.get("agents", req.parentAgentId)?.subtreeId : undefined) ?? agentId;
		const effectiveDepth = req.depth ?? (req.parentAgentId ? (this.store.get("agents", req.parentAgentId)?.depth ?? 0) + 1 : 0);
		const effectiveBoardChannel =
			req.toolScope?.defaultChannel ??
			(req.role === "worker" && effectiveSubtreeId ? `team-${effectiveSubtreeId}` : effectiveDepth > 0 && effectiveSubtreeId ? `team-${effectiveSubtreeId}` : "swarm");
		const passiveSnapshotOnExit = req.passiveSnapshotOnExit ?? req.toolScope?.passiveSnapshotOnExit ?? false;
		const buildTools = (driverKind: string, driverId: string) => {
			const modelHint = req.model ?? this.router.getDriverConfig?.(driverId)?.model;
			// Enforce strict 2-role binary invariant:
			// - leaf workers NEVER gain spawn permissions;
			// - non-worker roles EITHER have spawning off entirely OR are allowed to recurse (`spawnTopology: true`).
			const canSpawnEffective = req.role === "worker" ? false : (req.canSpawn ?? req.toolScope?.canSpawn ?? false);
			const spawnAgentsEffective = req.role === "worker" ? false : (req.toolScope?.spawnAgents ?? false);
			if (req.role !== "worker" && (canSpawnEffective || spawnAgentsEffective) && req.toolScope?.spawnTopology === false) {
				throw new Error(
					`Non-recursive spawning is not allowed for role "${req.role}": either disable spawning completely or allow topology recursion (spawnTopology: true).`,
				);
			}
			const spawnTopologyEffective =
				req.role === "worker"
					? false
					: Boolean(canSpawnEffective || spawnAgentsEffective || req.toolScope?.spawnTopology);
			const allowedSpawnTopologiesEffective = req.role === "worker" ? undefined : req.toolScope?.allowedSpawnTopologies;
			const rawTools = req.tools ??
				this.defaultToolsFor(req.role, {
					...(req.toolScope ?? {}),
					canSpawn: canSpawnEffective,
					spawnAgents: spawnAgentsEffective,
					spawnTopology: spawnTopologyEffective,
					allowedSpawnTopologies: allowedSpawnTopologiesEffective,
					subtreeId: effectiveSubtreeId,
					readOnly: req.readOnly ?? req.toolScope?.readOnly ?? false,
					excludeSkills: req.skills,
					deniedReadPaths: effectiveDeniedReadPaths,
					includeWorkspaceTools: req.toolScope?.includeWorkspaceTools ?? driverKind === "pi-in-process",
					...(driverKind === "pi-in-process" && isOpenAiEditModel(modelHint) ? { editFormat: "apply_patch" as const } : {}),
				});
			return this.wrapToolsWithInboxPiggyback(agentId, rawTools);
		};

		if (req.toolScope?.extendedTools?.length) {
			materializeToolSchemas(workspace, req.toolScope.extendedTools);
		}
		if (this.fieldGuideState.status === "enabled" && this.fieldGuideState.snapshot && !req.readOnly && req.role !== "reviewer") {
			mirrorFieldGuideToWorktree(workspace, this.fieldGuideState.snapshot);
		}

		const staticSkills = this.skills.staticPromptFor(req.role, req.skills);
		const onDemandCatalog = req.toolScope?.skills !== false
			? this.skills.renderOnDemandCatalog(req.role, req.skills)
			: "";
		const extendedToolsHint = req.toolScope?.extendedTools?.length
			? "Extended tools are cataloged in `.swarm/tools/INDEX.md`; read `.swarm/tools/<name>.json` and invoke via `call_tool(name, arguments)`."
			: "";
		// Inject immutable KV-cache-safe wave Field Guide snapshot for non-reviewer roles (never leaks generator state to blind reviewers).
		const fieldGuideBlock =
			this.fieldGuideState.status === "enabled" && this.fieldGuideState.snapshot && req.role !== "reviewer" && req.handle !== "dreamer"
				? this.fieldGuideState.snapshot.trim()
				: "";
		const offlineHint = this.networkOffWorkers
			? "Offline sandbox policy: outbound internet access is disabled. Solve strictly from the local workspace and provided tools; do not attempt web searches, curl/wget, remote git fetches, or external API calls."
			: "";
		const composedSystemPrompt = [req.systemPrompt, offlineHint, fieldGuideBlock, staticSkills, onDemandCatalog, extendedToolsHint]
			.filter((s): s is string => Boolean(s && s.trim()))
			.join("\n\n") || undefined;

		const cacheKeyPrefix = req.cacheKeyPrefix ?? `${this.runId}:${req.role}`;
		const compactionPolicy = {
			watermarkFraction: 0.70,
			keepRecentTurns: 6,
			minPruneBytes: 1024,
			maxCompactionsBeforeHandoff: 2,
			pinnedChecklist: pinnedChecklist.length ? pinnedChecklist : undefined,
			spillArtifact: (label: string, content: string) => {
				const rec = this.artifacts.put(label, content, { mimeType: "text/plain", createdBy: agentId });
				return { id: rec.id, sha256: rec.sha256 };
			},
			onCompacted: (ev: { strategy: "micro" | "anchor"; beforeTokens: number; afterTokens: number; prunedCount: number; compactionCount: number }) => {
				this.bus.emit(this.runId, "agent.compacted", { agentId, ...ev }, agentId);
			},
		};

		let tools = buildTools(selection.driver.kind, selection.driver.id);
		let mcpReg = this.mcp.registerWorker({
			runId: this.runId,
			agentId,
			role: req.role,
			workspace,
			tools,
		});

		const now = Date.now();
		const initialSpawnModel = resolveModelForDriver(selection.driver.id, true);
		let currentEffort = resolveEffortForDriver(selection.driver.id);
		const loggedSpawnModel = initialSpawnModel ?? this.router.getDriverConfig?.(selection.driver.id)?.model;
		let agent: AgentRecord = {
			id: agentId,
			runId: this.runId,
			handle: req.handle?.trim() || shortHandle(agentId),
			role: req.role,
			driverId: selection.driver.id,
			model: loggedSpawnModel,
			parentAgentId: req.parentAgentId,
			subtreeId: effectiveSubtreeId,
			boardChannel: effectiveBoardChannel,
			depth: effectiveDepth,
			taskId: req.taskId,
			workspace,
			branch,
			status: "running",
			turns: 0,
			spent: {},
			createdAt: now,
			updatedAt: now,
		};
		this.bus.save("agents", agent, agentId);
		this.bus.emit(
			this.runId,
			"agent.spawned",
			{
				agentId,
				role: req.role,
				driverId: selection.driver.id,
				model: loggedSpawnModel,
				...(currentEffort ? { effort: currentEffort } : {}),
				taskId: req.taskId,
				workspace,
				waitedMs: selection.waitedMs || undefined,
			},
			agentId,
		);
		this.bus.emit(this.runId, "agent.status", { status: "running" }, agentId);

		const transcriptDir = join(this.runDir, "transcripts");
		mkdirSync(transcriptDir, { recursive: true });
		const transcriptRel = `transcripts/${agentId}.jsonl`;
		const transcriptAbs = join(this.runDir, transcriptRel);

		let lastToolSig = "";
		let turnStartedAtMs = 0;
		let firstActivityMs: number | undefined;
		let turnToolLog: Array<{
			ts: number;
			kind: "call" | "result" | "error";
			tool?: string;
			isMcp?: boolean;
			isError?: boolean;
			argsPreview?: string;
			outputPreview?: string;
			durationMs?: number;
			message?: string;
		}> = [];
		let turnApiUsageLog: Array<{
			ts: number;
			inputTokens?: number;
			cachedTokens?: number;
			cacheWriteTokens?: number;
			outputTokens?: number;
			reasoningTokens?: number;
			totalTokens?: number;
			compacted?: boolean;
		}> = [];

		const markFirstActivity = (): void => {
			if (firstActivityMs === undefined && turnStartedAtMs > 0) {
				firstActivityMs = Math.max(0, Date.now() - turnStartedAtMs);
			}
		};

		const handleActivity = (ev: WorkerActivityEvent): void => {
			if (ev.type !== "session") {
				markFirstActivity();
			}
			if (ev.type === "session") {
				const latest = this.store.get("agents", agentId) ?? agent;
				agent = {
					...latest,
					sessionId: ev.sessionId,
					model: ev.model ?? latest.model,
					updatedAt: Date.now(),
				};
				this.bus.save("agents", agent, agentId);
			} else if (ev.type === "tool_call") {
				const rawPreview = ev.argsPreview ? this.bus.redactor.redactText(ev.argsPreview) : undefined;
				// Strip verbose absolute worktree prefix so mid-turn loop detection & traces distinguish sibling files cleanly.
				const cleanArgs = rawPreview
					? rawPreview.replaceAll(`${workspace}/`, "./").replaceAll(workspace, ".").slice(0, 512)
					: undefined;
				lastToolSig = `${ev.name}:${cleanArgs ?? ""}`.slice(0, 200);
				this.recordRecentTool(agentId, ev.name, false);
				turnToolLog.push({ ts: Date.now(), kind: "call", tool: ev.name, isMcp: ev.isMcp, argsPreview: cleanArgs });
				this.bus.emit(
					this.runId,
					"driver.tool_call",
					{
						tool: ev.name,
						...(ev.callId ? { callId: ev.callId } : {}),
						argsPreview: cleanArgs,
						isMcp: Boolean(ev.isMcp),
						driverId: selection.driver.id,
					},
					agentId,
				);
			} else if (ev.type === "tool_result") {
				const cleanOut = ev.outputPreview ? this.bus.redactor.redactText(ev.outputPreview).slice(0, 500) : undefined;
				turnToolLog.push({
					ts: Date.now(),
					kind: "result",
					tool: ev.name,
					isMcp: ev.isMcp,
					isError: Boolean(ev.isError),
					outputPreview: cleanOut,
					durationMs: ev.durationMs,
				});
				this.bus.emit(
					this.runId,
					"driver.tool_result",
					{
						tool: ev.name,
						...(ev.callId ? { callId: ev.callId } : {}),
						isError: Boolean(ev.isError),
						outputPreview: cleanOut,
						durationMs: ev.durationMs,
						isMcp: Boolean(ev.isMcp),
						driverId: selection.driver.id,
					},
					agentId,
				);
			} else if (ev.type === "api_usage") {
				turnApiUsageLog.push({
					ts: Date.now(),
					...(ev.inputTokens !== undefined ? { inputTokens: ev.inputTokens } : {}),
					...(ev.cachedTokens !== undefined ? { cachedTokens: ev.cachedTokens } : {}),
					...(ev.cacheWriteTokens !== undefined ? { cacheWriteTokens: ev.cacheWriteTokens } : {}),
					...(ev.outputTokens !== undefined ? { outputTokens: ev.outputTokens } : {}),
					...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}),
					...(ev.totalTokens !== undefined ? { totalTokens: ev.totalTokens } : {}),
					...(ev.compacted ? { compacted: true } : {}),
				});
			} else if (ev.type === "error") {
				const cleanErr = this.bus.redactor.redactText(ev.message).slice(0, 500);
				turnToolLog.push({ ts: Date.now(), kind: "error", message: cleanErr });
				this.bus.emit(this.runId, "driver.error", { message: cleanErr, driverId: selection.driver.id }, agentId);
			}
		};

		const resolveLedgerHookFile = (driverKind: typeof selection.driver.kind): string | undefined =>
			this.pushLedger && driverKind === "claude-cli"
				? this.pushLedger.resolveClaudeHookFile(agentId, effectiveDeniedReadPaths)
				: undefined;
		let currentLedgerHookFile = resolveLedgerHookFile(selection.driver.kind);

		let session: WorkerSession;
		try {
			session = await selection.driver.spawn({
				runId: this.runId,
				agentId,
				role: req.role,
				workspace,
				systemPrompt: composedSystemPrompt,
				model: initialSpawnModel,
				effort: currentEffort,
				maxTurns: req.maxTurns,
				readOnly: req.readOnly,
				deniedReadPaths: effectiveDeniedReadPaths,
				networkOff: this.networkOffWorkers,
				cacheKeyPrefix,
				compaction: compactionPolicy,
				mcp: mcpReg.connection,
				tools,
				...(currentLedgerHookFile ? { ledgerHookFile: currentLedgerHookFile } : {}),
				onActivity: handleActivity,
			});
		} catch (error) {
			mcpReg.unregister();
			selection.release();
			this.updateAgentStatus(agentId, "failed", error instanceof Error ? error.message : String(error));
			throw error;
		}

		const abort = new AbortController();
		type LastTurnOutcome = { readonly status: WorkerTurnResult["status"]; readonly error?: string };
		type PendingRollover = { readonly reason: string; readonly failedApproaches?: string[] };
		type EscalationState =
			| { readonly status: "ready"; readonly used: number }
			| { readonly status: "armed"; readonly used: number; readonly reason: string; readonly targetMinTier: DriverTier }
			| { readonly status: "exhausted"; readonly used: number };
		type WorkerHandleState =
			| {
				readonly kind: "idle";
				readonly lastOutcome?: LastTurnOutcome;
				readonly pendingRollover?: PendingRollover;
			}
			| {
				readonly kind: "running_turn";
				readonly lastOutcome?: LastTurnOutcome;
			}
			| {
				readonly kind: "broken";
				readonly error: string;
			}
			| {
				readonly kind: "closed";
				readonly finalStatus: TerminalAgentStatus;
				readonly reason?: string;
			};
		let handleState: WorkerHandleState = { kind: "idle" };
		let escalationState: EscalationState = { status: "ready", used: 0 };
		const transitionToIdle = (lastOutcome: LastTurnOutcome, pendingRollover?: PendingRollover): void => {
			if (handleState.kind !== "closed" && handleState.kind !== "broken") {
				handleState = { kind: "idle", lastOutcome, pendingRollover };
			}
		};
		const attemptedDrivers = new Set<string>([selection.driver.id]);
		let pendingPermitWaitMs = selection.waitedMs ?? 0;

		const findHigherHealthyTier = (): DriverTier | undefined => {
			if (!this.router.getDriverTier) return undefined;
			const currentTier = this.router.getDriverTier(selection.driver.id);
			const target = nextHigherTier(currentTier);
			if (!target) return undefined;
			const targetRank = TIER_ORDER.indexOf(target);
			const hasHigher = this.router.status().some(
				(s) =>
					s.state === "healthy" &&
					s.driverId !== selection.driver.id &&
					!attemptedDrivers.has(s.driverId) &&
					TIER_ORDER.indexOf(this.router.getDriverTier!(s.driverId)) >= targetRank,
			);
			return hasHigher ? target : undefined;
		};

		const armEscalation = (reason: string): boolean => {
			if (handleState.kind === "closed" || handleState.kind === "broken") return false;
			if (escalationState.status !== "ready") return false;
			const target = findHigherHealthyTier();
			if (!target) return false;
			escalationState = { status: "armed", used: escalationState.used, reason, targetMinTier: target };
			return true;
		};

		const consumeEscalation = (): { reason: string; targetMinTier: DriverTier } | undefined => {
			if (escalationState.status !== "armed") return undefined;
			const armed = escalationState;
			escalationState = armed.used >= 2 ? { status: "exhausted", used: armed.used } : { status: "ready", used: armed.used };
			return { reason: armed.reason, targetMinTier: armed.targetMinTier };
		};

		const recordEscalationUsed = (): void => {
			const nextUsed = escalationState.used + 1;
			escalationState = nextUsed >= 2 ? { status: "exhausted", used: nextUsed } : { status: "ready", used: nextUsed };
		};

		const switchSessionWithHandoff = async (params: {
			reason: string;
			reasonKind: "compaction_limit" | "stall_escalation";
			originalPrompt: string;
			failedApproaches?: string[];
			escalateToTier?: DriverTier;
			signal: AbortSignal;
		}): Promise<{ prompt: string; escalated: boolean }> => {
			const fromDriver = selection.driver.id;
			const fromTier: DriverTier = this.router.getDriverTier?.(fromDriver) ?? "standard";
			const handoff = synthesizeHandoffFile({
				runId: this.runId,
				agentId,
				fromDriver,
				reason: params.reason,
				reasonKind: params.reasonKind,
				originalPrompt: params.originalPrompt,
				workspace,
				worktrees: this.worktrees,
				store: this.store,
				failedApproaches: params.failedApproaches,
				acceptanceCriteria: assignedTask?.acceptanceCriteria,
				ownedPaths: assignedTask?.ownedPaths,
			});

			let nextSelection = selection;
			let switchedDriver = false;
			if (params.escalateToTier) {
				try {
					const candidate = await this.trackProviderWait(() =>
						this.router.acquireForRole(req.role, {
							minTier: params.escalateToTier,
							avoidDrivers: [...attemptedDrivers, ...(req.avoidDrivers ?? [])],
							signal: params.signal,
						}),
					);
					const candidateTier = this.router.getDriverTier?.(candidate.driver.id) ?? "standard";
					if (candidate.driver.id !== fromDriver && TIER_ORDER.indexOf(candidateTier) > TIER_ORDER.indexOf(fromTier)) {
						nextSelection = candidate;
						switchedDriver = true;
					} else {
						candidate.release();
					}
				} catch {
					// Fall back to same-driver clean-slate respawn.
				}
			}

			await session.close().catch(() => {});
			if (switchedDriver) {
				selection.release();
				mcpReg.unregister();
				selection = nextSelection;
				pendingPermitWaitMs += nextSelection.waitedMs ?? 0;
				attemptedDrivers.add(selection.driver.id);
				recordEscalationUsed();
				tools = buildTools(selection.driver.kind, selection.driver.id);
				mcpReg = this.mcp.registerWorker({ runId: this.runId, agentId, role: req.role, workspace, tools });
				const latestEsc = this.store.get("agents", agentId) ?? agent;
				agent = { ...latestEsc, driverId: selection.driver.id, sessionId: undefined, model: undefined, updatedAt: Date.now() };
				this.bus.save("agents", agent, agentId);
				const toTier: DriverTier = this.router.getDriverTier?.(selection.driver.id) ?? "standard";
				this.bus.emit(
					this.runId,
					"agent.escalated",
					{ agentId, fromDriver, toDriver: selection.driver.id, fromTier, toTier, reason: params.reason },
					agentId,
				);
			}

			this.bus.emit(
				this.runId,
				"agent.handoff",
				{
					agentId,
					fromDriver,
					toDriver: selection.driver.id,
					workspace,
					handoffPath: handoff.handoffPath,
					reasonKind: params.reasonKind,
					waitedMs: switchedDriver ? nextSelection.waitedMs || undefined : undefined,
				},
				agentId,
			);

			try {
				currentEffort = resolveEffortForDriver(
					selection.driver.id,
					params.reasonKind === "stall_escalation" ? currentEffort : undefined,
				);
				currentLedgerHookFile = resolveLedgerHookFile(selection.driver.kind);
				session = await selection.driver.spawn({
					runId: this.runId,
					agentId,
					role: req.role,
					workspace,
					systemPrompt: composedSystemPrompt,
					model: resolveModelForDriver(selection.driver.id, !switchedDriver),
					effort: currentEffort,
					maxTurns: req.maxTurns,
					readOnly: req.readOnly,
					deniedReadPaths: effectiveDeniedReadPaths,
					networkOff: this.networkOffWorkers,
					cacheKeyPrefix,
					compaction: compactionPolicy,
					mcp: mcpReg.connection,
					tools,
					...(currentLedgerHookFile ? { ledgerHookFile: currentLedgerHookFile } : {}),
					onActivity: handleActivity,
				});
				this.pushLedger?.updateAgentDriver({
					agentId,
					driverKind: selection.driver.kind,
					supportsSteer: selection.driver.capabilities.supportsSteer,
					supportsResume: selection.driver.capabilities.supportsResume,
					hookFile: currentLedgerHookFile,
				});
			} catch (error) {
				handleState = { kind: "broken", error: error instanceof Error ? error.message : String(error) };
				throw error;
			}
			return { prompt: handoff.prompt, escalated: switchedDriver };
		};

		const store = this.store;
		const handle: WorkerHandle = {
			get agent() {
				return store.get("agents", agentId) ?? agent;
			},
			workspace,
			branch,
			get session() {
				return session;
			},
			get selection() {
				return selection;
			},
			runTurn: async (prompt: string, opts: { signal?: AbortSignal; outputSchema?: JsonSchema; timeoutMs?: number } = {}): Promise<WorkerTurnResult> => {
				if (handleState.kind === "closed") {
					throw new Error(`Worker ${agentId} is already closed (${handleState.finalStatus})`);
				}
				if (handleState.kind === "broken") {
					throw new Error(`Worker ${agentId} session is broken after respawn failure (${handleState.error})`);
				}
				if (handleState.kind === "running_turn") {
					throw new Error(`Worker ${agentId} already has an active turn in flight`);
				}
				const rollover = handleState.pendingRollover;
				const prevOutcome = handleState.lastOutcome;
				handleState = { kind: "running_turn", lastOutcome: prevOutcome };
				let currentPrompt = prompt;
				let rpmRetries = 0;
				this.pushLedger?.onOuterTurnStart(agentId, { hasOutputSchema: Boolean(opts.outputSchema), prompt });

				try {
					// Tier 2 Clean-Slate Handoff rollover before starting a new turn on a heavily compacted session.
					// Because this boundary already resets the KV cache, opportunistically escalate to a higher tier if available.
					if (rollover && this.autoHandoffOnSecondCompaction) {
						const rolloverSignal = opts.signal
							? AbortSignal.any([lifecycleSignal, abort.signal, opts.signal])
							: AbortSignal.any([lifecycleSignal, abort.signal]);
						const targetTier = escalationState.status === "ready" ? findHigherHealthyTier() : undefined;
						const switched = await switchSessionWithHandoff({
							reason: rollover.reason,
							reasonKind: "compaction_limit",
							originalPrompt: prompt,
							failedApproaches: rollover.failedApproaches,
							escalateToTier: targetTier,
							signal: rolloverSignal,
						});
						currentPrompt = `${switched.prompt}\n\nNext instruction:\n${prompt}`;
					}

					for (;;) {
						const combinedSignal = opts.signal
							? AbortSignal.any([lifecycleSignal, abort.signal, opts.signal])
							: AbortSignal.any([lifecycleSignal, abort.signal]);

						if (combinedSignal.aborted) {
							transitionToIdle({ status: "interrupted" });
							return { status: "interrupted", finalText: "" };
						}

						lastToolSig = "";
						turnStartedAtMs = Date.now();
						firstActivityMs = undefined;
						turnToolLog = [];
						turnApiUsageLog = [];
						const turnProviderWaitMs = pendingPermitWaitMs;
						pendingPermitWaitMs = 0;

						const unsubMcpAct = this.bus.on((ev) => {
							if (ev.runId === this.runId && ev.nodeId === agentId && (ev.type === "mcp.tool_call" || ev.type === "mcp.tool_result")) {
								markFirstActivity();
							}
						});

						let rawRes: WorkerTurnResult;
						const endActiveTurn = this.beginActiveTurn(agentId);
						let turnTiming: { grossMs: number; execMs: number; parkedMs: number };
						try {
							rawRes = await session.runTurn(currentPrompt, { ...opts, signal: combinedSignal });
						} finally {
							turnTiming = endActiveTurn();
							unsubMcpAct();
						}
						const isLedgerYield = Boolean(
							this.pushLedger &&
							rawRes.status === "yielded" &&
							this.pushLedger.hasPendingCheckpoint(agentId) &&
							!combinedSignal.aborted,
						);
						if (!isLedgerYield && this.pushLedger?.hasPendingCheckpoint(agentId)) {
							this.pushLedger.cancelPendingCheckpoint(agentId, {
								disableForAgent: rawRes.status === "failed",
							});
						}
						// Automatically capture WIP + content-addressed tree snapshot on every write-worker turn exit/interrupt
						// (skipped on transparent Arm B ledger checkpoint yields so git history stays clean).
						let workspaceSnapshot = rawRes.workspaceSnapshot;
						if (!isLedgerYield && !req.readOnly && branch) {
							const wipSha = this.worktrees.commitWip(workspace, `one-piece(${agent.handle}): turn ${agent.turns + 1}`);
							const headSha = this.worktrees.headSha(workspace);
							const treeSha = this.worktrees.treeSha?.(workspace);
							const hasEdits = Boolean(wipSha) || (Boolean(headSha) && headSha !== initialBaseHeadSha);
							workspaceSnapshot = { headSha, treeSha, wipSha, hasEdits };
						}
						const res: WorkerTurnResult = workspaceSnapshot ? { ...rawRes, workspaceSnapshot } : rawRes;
						const latest = this.store.get("agents", agentId) ?? agent;
						const nextAgentSpent = {
							...latest.spent,
							exec_ms: (latest.spent.exec_ms ?? 0) + turnTiming.execMs,
							provider_wait_ms: (latest.spent.provider_wait_ms ?? 0) + turnProviderWaitMs,
							parked_wait_ms: (latest.spent.parked_wait_ms ?? 0) + turnTiming.parkedMs,
							waited_ms: (latest.spent.waited_ms ?? 0) + turnProviderWaitMs + turnTiming.parkedMs,
						};
						agent = {
							...latest,
							turns: latest.turns + 1,
							sessionId: res.sessionId ?? latest.sessionId,
							model: res.model ?? latest.model,
							spent: nextAgentSpent,
							updatedAt: Date.now(),
						};
						this.bus.save("agents", agent, agentId);

						let turnTokens: number | undefined;
						if (res.usage) {
							const computed = res.usage.totalTokens ?? ((res.usage.inputTokens ?? 0) + (res.usage.outputTokens ?? 0));
							turnTokens = computed || undefined;
							this.chargeBudget(agentId, selection.driver.id, turnTokens, res.usage.usd, undefined, res.usage, agent.model);
						}
						const diffSha = this.worktrees.diffSha(workspace);
						const cleanError = res.status === "failed" || res.status === "rate_limited"
							? this.bus.redactor.redactText(res.error)
							: undefined;
						const reportedDurationMs = res.usage?.durationMs ?? turnTiming.grossMs;
						const transcriptEntry = {
							ts: Date.now(),
							turn: agent.turns,
							driverId: selection.driver.id,
							model: agent.model,
							sessionId: agent.sessionId,
							status: res.status,
							durationMs: reportedDurationMs,
							execMs: turnTiming.execMs,
							providerWaitMs: turnProviderWaitMs || undefined,
							parkedWaitMs: turnTiming.parkedMs || undefined,
							waitedMs: turnProviderWaitMs || undefined,
							firstActivityMs,
							diffSha,
							usage: res.usage,
							prompt: this.bus.redactor.redactText(currentPrompt),
							finalText: this.bus.redactor.redactText(res.finalText ?? ""),
							error: cleanError,
							quotaError: res.status === "rate_limited"
								? { ...res.quotaError, raw: this.bus.redactor.redactText(res.quotaError.raw) }
								: undefined,
							tools: turnToolLog,
							...(turnApiUsageLog.length > 0 ? { apiUsageSteps: turnApiUsageLog } : {}),
						};
						try {
							appendFileSync(transcriptAbs, `${JSON.stringify(transcriptEntry)}\n`, "utf8");
						} catch {
							// Best-effort durable transcript write; never crash worker turn.
						}

						const cachedTok = res.usage?.cachedTokens;
						const inputTok = res.usage?.inputTokens ?? 0;
						const cacheWriteTok = res.usage?.cacheWriteTokens ?? 0;
						// pi-ai splits inputTokens (uncached) from cachedTokens; CLI drivers (Codex/Grok/Agy) report inputTokens inclusive of cachedTokens.
						const totalPromptIn = selection.driver.kind === "pi-in-process"
							? inputTok + (cachedTok ?? 0) + cacheWriteTok
							: Math.max(inputTok, cachedTok ?? 0);
						const cacheHitRate = cachedTok !== undefined && totalPromptIn > 0
							? Math.min(1, Math.round((cachedTok / totalPromptIn) * 10_000) / 10_000)
							: undefined;

						this.bus.emit(
							this.runId,
							"agent.turn",
							{
								turn: agent.turns,
								driverId: selection.driver.id,
								model: agent.model,
								status: res.status,
								toolSig: lastToolSig || undefined,
								diffSha,
								durationMs: reportedDurationMs,
								execMs: turnTiming.execMs,
								waitedMs: turnProviderWaitMs || undefined,
								providerWaitMs: turnProviderWaitMs || undefined,
								parkedWaitMs: turnTiming.parkedMs || undefined,
								firstActivityMs,
								inputTokens: res.usage?.inputTokens,
								outputTokens: res.usage?.outputTokens,
								cachedTokens: res.usage?.cachedTokens,
								cacheWriteTokens: res.usage?.cacheWriteTokens,
								cacheHitRate,
								reasoningTokens: res.usage?.reasoningTokens,
								totalTokens: turnTokens,
								usd: res.usage?.usd,
								error: cleanError?.slice(0, 600),
								quotaErrorKind: res.status === "rate_limited" ? res.quotaError.kind : undefined,
								promptBytes: Buffer.byteLength(currentPrompt),
								finalTextBytes: Buffer.byteLength(res.finalText ?? ""),
								transcriptFile: transcriptRel,
								...(isLedgerYield ? { ledgerYield: true } : {}),
							},
							agentId,
						);

						// If TriggerEngine armed a stall escalation during this turn, immediately escalate cleanly at this cold boundary.
						const pendingEsc = consumeEscalation();
						if (pendingEsc && !combinedSignal.aborted) {
							const escalated = await switchSessionWithHandoff({
								reason: pendingEsc.reason,
								reasonKind: "stall_escalation",
								originalPrompt: prompt,
								failedApproaches: res.failedApproaches,
								escalateToTier: pendingEsc.targetMinTier,
								signal: combinedSignal,
							});
							if (escalated.escalated) {
								if (isLedgerYield) this.pushLedger?.cancelPendingCheckpoint(agentId);
								currentPrompt = escalated.prompt;
								rpmRetries = 0;
								continue;
							}
						}

						// Transparent Arm B ACP checkpoint-resume continuation: emit `board.ledger_pushed` strictly
						// AFTER the yielded `agent.turn` event and immediately resume the same KV-cached session.
						if (isLedgerYield && this.pushLedger) {
							const delta = this.pushLedger.commitCheckpointYield(agentId);
							if (delta) {
								currentPrompt = `${delta.text}\n\nContinue your task from where you left off. Do not repeat completed work.`;
								continue;
							}
						}

						if (res.usage?.durationMs && res.usage.durationMs > 0) {
							this.router.reportTurnLatency?.(selection.driver.id, res.usage.durationMs);
						}

						switch (res.status) {
							case "completed":
							case "yielded":
							case "interrupted": {
								if (res.status === "completed") this.router.reportSuccess(selection.driver.id);
								transitionToIdle(
									{ status: res.status },
									res.needsHandoff && this.autoHandoffOnSecondCompaction
										? { reason: "Session hit compaction rollover threshold", failedApproaches: res.failedApproaches }
										: undefined,
								);
								return res;
							}

							case "failed": {
								transitionToIdle(
									{ status: "failed", error: res.error },
									res.needsHandoff && this.autoHandoffOnSecondCompaction
										? { reason: "Session hit compaction rollover threshold", failedApproaches: res.failedApproaches }
										: undefined,
								);
								return res;
							}

							case "rate_limited": {
								// Class 1: Transient RPM / 429 / 529 -> jittered backoff on same worker
								if (res.quotaError.kind === "transient_rpm" && rpmRetries < 3) {
									rpmRetries += 1;
									const waitMs = res.quotaError.retryAfterMs ?? Math.min(30_000, 1_500 * 2 ** (rpmRetries - 1) + Math.floor(Math.random() * 500));
									this.bus.emit(
										this.runId,
										"quota.retry",
										{
											driverId: selection.driver.id,
											attempt: rpmRetries,
											waitMs,
											reason: this.bus.redactor.redactText(res.error || res.quotaError.raw).slice(0, 240),
										},
										agentId,
									);
									await this.trackProviderWait(() => delay(waitMs, undefined, { signal: combinedSignal }));
									pendingPermitWaitMs += waitMs;
									continue;
								}

								// Class 2 (window exhausted) or Class 3 (hard auth/weekly cap): mark driver + failover worktree!
								const failedDriver = selection.driver.id;
								this.router.reportQuotaError(failedDriver, res.quotaError);

								let nextSelection;
								try {
									nextSelection = await this.trackProviderWait(() =>
										this.router.acquireForRole(req.role, {
											avoidDrivers: [...attemptedDrivers, ...(req.avoidDrivers ?? [])],
											requireOutputSchema: req.requireOutputSchema,
											preferFastOrchestrator: req.preferFastOrchestrator ?? isCriticalPathOrchestrator,
											signal: combinedSignal,
										}),
									);
								} catch {
									transitionToIdle({ status: "rate_limited", error: res.error });
									return res;
								}

								if (attemptedDrivers.has(nextSelection.driver.id)) {
									nextSelection.release();
									transitionToIdle({ status: "rate_limited", error: res.error });
									return res;
								}

								// On read-only planner/scout/reviewer quota failover, replay the original prompt
								// verbatim instead of injecting `.swarm/HANDOFF.md` with `git diff` commands that
								// fail permission checks on read-only sessions (writable workers still get full handoff!).
								const isZeroWorkFailover = Boolean(req.readOnly);
								const handoff = isZeroWorkFailover
									? { handoffPath: "", prompt }
									: synthesizeHandoffFile({
										runId: this.runId,
										agentId,
										fromDriver: failedDriver,
										reason: res.error || res.quotaError.raw,
										reasonKind: "quota_failover",
										originalPrompt: prompt,
										workspace,
										worktrees: this.worktrees,
										store: this.store,
										failedApproaches: res.failedApproaches,
										acceptanceCriteria: assignedTask?.acceptanceCriteria,
										ownedPaths: assignedTask?.ownedPaths,
									});

								await session.close().catch(() => {});
								selection.release();
								mcpReg.unregister();

								selection = nextSelection;
								pendingPermitWaitMs += nextSelection.waitedMs ?? 0;
								attemptedDrivers.add(selection.driver.id);
								tools = buildTools(selection.driver.kind, selection.driver.id);
								mcpReg = this.mcp.registerWorker({ runId: this.runId, agentId, role: req.role, workspace, tools });

								const latestHandoff = this.store.get("agents", agentId) ?? agent;
								agent = { ...latestHandoff, driverId: selection.driver.id, sessionId: undefined, model: undefined, updatedAt: Date.now() };
								this.bus.save("agents", agent, agentId);
								this.bus.emit(
									this.runId,
									"agent.handoff",
									{
										agentId,
										fromDriver: failedDriver,
										toDriver: selection.driver.id,
										workspace,
										handoffPath: handoff.handoffPath,
										reasonKind: "quota_failover",
										waitedMs: nextSelection.waitedMs || undefined,
									},
									agentId,
								);

								try {
									currentEffort = resolveEffortForDriver(selection.driver.id);
									currentLedgerHookFile = resolveLedgerHookFile(selection.driver.kind);
									session = await selection.driver.spawn({
										runId: this.runId,
										agentId,
										role: req.role,
										workspace,
										systemPrompt: composedSystemPrompt,
										model: resolveModelForDriver(selection.driver.id, false),
										effort: currentEffort,
										maxTurns: req.maxTurns,
										readOnly: req.readOnly,
										deniedReadPaths: effectiveDeniedReadPaths,
										networkOff: this.networkOffWorkers,
										cacheKeyPrefix,
										compaction: compactionPolicy,
										mcp: mcpReg.connection,
										tools,
										...(currentLedgerHookFile ? { ledgerHookFile: currentLedgerHookFile } : {}),
										onActivity: handleActivity,
									});
									this.pushLedger?.updateAgentDriver({
										agentId,
										driverKind: selection.driver.kind,
										supportsSteer: selection.driver.capabilities.supportsSteer,
										supportsResume: selection.driver.capabilities.supportsResume,
										hookFile: currentLedgerHookFile,
									});
								} catch (error) {
									handleState = { kind: "broken", error: error instanceof Error ? error.message : String(error) };
									throw error;
								}
								currentPrompt = handoff.prompt;
								rpmRetries = 0;
								break;
							}

							default:
								return assertNever(res, "Unhandled WorkerTurnResult status");
						}
					}
				} catch (error) {
					transitionToIdle({
						status: "failed",
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				} finally {
					this.pushLedger?.onOuterTurnEnd(agentId);
				}
			},
			steer: (msg) => (handleState.kind === "closed" || handleState.kind === "broken" ? Promise.resolve() : (session.steer?.(msg) ?? Promise.resolve())),
			interrupt: () => (handleState.kind === "closed" || handleState.kind === "broken" ? Promise.resolve() : (session.interrupt?.() ?? Promise.resolve())),
			close: async () => {
				if (handleState.kind === "closed") return;
				// Passive deliverable capture: automatically snapshot & verify committed worker edits
				// even when the worker never called `report_finding` manually.
				if (passiveSnapshotOnExit && !req.readOnly && !this.closeoutAbort.signal.aborted) {
					try {
						const wipSha = this.worktrees.commitWip(workspace, `${agent.handle}: passive snapshot`);
						const headAfter = this.worktrees.headSha(workspace);
						const hasEdits = Boolean(wipSha) || Boolean(headAfter && initialBaseHeadSha && headAfter !== initialBaseHeadSha);
						if (hasEdits) {
							const treeSha = this.worktrees.treeSha?.(workspace) ?? this.worktrees.diffSha(workspace);
							const alreadySubmitted = this.store
								.list("findings", { runId: this.runId })
								.some((f) => f.authorAgentId === agentId && f.submissions.some((s) => s.treeSha === treeSha));
							if (!alreadySubmitted) {
								const diff = this.worktrees.diffStat(workspace, initialBaseHeadSha);
								await this.trust.submitFinding(
									{
										agentId,
										driverId: selection.driver.id,
										taskId: req.taskId,
										workspace,
										claim: `${agent.handle} passive workspace deliverable`,
										summary: `Auto-captured worktree changes on exit.\nDiff:\n${diff.slice(0, 1200)}`,
										level: "empirical",
									},
									this.closeoutAbort.signal,
								);
							}
						}
					} catch {
						// Best-effort passive capture; never block worker teardown.
					}
				}
				const finalStatus: TerminalAgentStatus =
					handleState.kind === "broken"
						? "failed"
						: handleState.lastOutcome?.status === "failed" || handleState.lastOutcome?.status === "rate_limited"
							? "failed"
							: handleState.lastOutcome?.status === "interrupted"
								? "stopped"
								: "done";
				const finalReason = handleState.kind === "broken" ? handleState.error : handleState.lastOutcome?.error;
				handleState = { kind: "closed", finalStatus, reason: finalReason };
				this.pushLedger?.unregisterAgent(agentId);
				this.activeHandles.delete(agentId);
				const latestClose = this.store.get("agents", agentId) ?? agent;
				if (latestClose.status === "running") {
					this.updateAgentStatus(agentId, finalStatus, finalReason);
				}
				await session.close().catch(() => {});
				mcpReg.unregister();
				selection.release();
			},
		};

		this.activeHandles.set(agentId, {
			handle,
			abort,
			lifecycleSignal,
			workspace,
			deniedReadPaths: effectiveDeniedReadPaths,
			armEscalation,
			isParked: false,
			currentTurnParkedWaitMs: 0,
		});
		this.pushLedger?.registerAgent({
			agentId,
			handle,
			driverKind: selection.driver.kind,
			supportsSteer: selection.driver.capabilities.supportsSteer,
			supportsResume: selection.driver.capabilities.supportsResume,
			hookFile: currentLedgerHookFile,
			role: req.role,
			...(req.taskBrief ? { taskBrief: req.taskBrief } : {}),
			...(req.ownedPaths?.length ? { ownedPaths: req.ownedPaths } : {}),
		});
		return handle;
	}

	async execute(plugin: TopologyPlugin, signal?: AbortSignal): Promise<TopologyOutcome & { reportPath: string }> {
		if (this.lifecycle.kind !== "ready") {
			throw new Error(`SwarmOS.execute() called in invalid lifecycle state "${this.lifecycle.kind}"`);
		}
		this.lifecycle = { kind: "executing", topology: plugin.name };
		const onExternalAbort = () => this.workAbort.abort(signal?.reason);
		signal?.addEventListener("abort", onExternalAbort, { once: true });
		this.bus.emit(this.runId, "run.started", { topology: plugin.name, goal: this.currentRun.goal.title });

		let outcome: TopologyOutcome;
		try {
			outcome = await plugin.run(this, {
				goal: this.currentRun.goal.text,
				rubric: this.currentRun.goal.rubric,
				signal: this.workAbort.signal,
				closeoutSignal: this.closeoutAbort.signal,
			});
		} catch (error) {
			outcome = {
				status: this.workAbort.signal.aborted ? "stopped" : "failed",
				summary: error instanceof Error ? error.message : String(error),
			};
		} finally {
			signal?.removeEventListener("abort", onExternalAbort);
		}

		// Close any lingering workers cleanly before final verification & closeout.
		await Promise.allSettled([...this.activeHandles.values()].map(({ handle }) => handle.close()));
		this.cleanupRunContainers();

		this.currentRun = transitionRun(this.currentRun, {
			type: "finish",
			status: outcome.status,
			reason: outcome.summary,
			now: Date.now(),
		}).next;
		const closedOut = await this.closeout.finalize(this.currentRun, outcome.summary);
		if (closedOut.nominatedFindingId !== undefined) {
			this.currentRun = transitionRun(this.currentRun, {
				type: "nominate",
				findingId: closedOut.nominatedFindingId,
				revision: closedOut.nominatedRevision,
				now: Date.now(),
			}).next;
		}
		this.currentRun = {
			...this.currentRun,
			spent: {
				...this.currentRun.spent,
				active_ms: this.activeElapsedMs(),
				worker_compute_ms: this.totalWorkerActiveMs,
				waited_ms: this.totalProviderWaitedMs,
				provider_waited_ms: this.totalProviderWaitedMs,
				parked_waited_ms: this.totalParkedWaitMs,
			},
			updatedAt: Date.now(),
		};
		this.bus.save("runs", this.currentRun);
		this.bus.emit(this.runId, "run.finished", {
			status: outcome.status,
			reason: outcome.summary,
			activeMs: this.activeElapsedMs(),
			workerComputeMs: this.totalWorkerActiveMs,
			waitedMs: this.totalProviderWaitedMs,
			providerWaitedMs: this.totalProviderWaitedMs,
			parkedWaitedMs: this.totalParkedWaitMs,
		});

		const nomination = closedOut.nominatedFindingId !== undefined
			? { nominatedFindingId: closedOut.nominatedFindingId, nominatedRevision: closedOut.nominatedRevision }
			: {};
		return {
			status: outcome.status,
			summary: outcome.summary,
			...nomination,
			reportPath: closedOut.reportPath,
		};
	}

	private disposeBudgetClock(state: BudgetClockState, label: string): BudgetClockState {
		switch (state.phase) {
			case "active":
				clearTimeout(state.reserveTimer);
				clearTimeout(state.hardTimer);
				break;
			case "paused":
			case "unbounded":
			case "expired":
			case "disposed":
				break;
			default:
				assertNever(state, `Unhandled ${label}`);
		}
		return { phase: "disposed" };
	}

	private clearWallBudgetTimers(): void {
		this.wallBudgetState = this.disposeBudgetClock(this.wallBudgetState, "wallBudgetState");
		this.activeBudgetState = this.disposeBudgetClock(this.activeBudgetState, "activeBudgetState");
		if (this.closeoutGraceTimer) {
			clearTimeout(this.closeoutGraceTimer);
			this.closeoutGraceTimer = undefined;
		}
	}

	private cleanupRunContainers(): void {
		if (!this.allowDockerSocket) return;
		try {
			const ids = execFileSync("docker", ["ps", "-q", "--filter", `label=onepiece-run=${this.runId}`], {
				encoding: "utf8",
				timeout: 5_000,
				stdio: ["ignore", "pipe", "ignore"],
			})
				.split(/\s+/)
				.map((s) => s.trim())
				.filter(Boolean);
			if (ids.length > 0) {
				execFileSync("docker", ["rm", "-f", ...ids], {
					timeout: 10_000,
					stdio: "ignore",
				});
			}
		} catch {
			// Best-effort cleanup; never fail run closeout or dispose if Docker is unavailable.
		}
	}

	async dispose(): Promise<void> {
		if (this.lifecycle.kind === "disposed") return;
		this.lifecycle = { kind: "disposed" };
		this.clearWallBudgetTimers();
		this.unsubBestPointer();
		this.unsubBoardInbox();
		this.pushLedger?.dispose();
		this.incomingWaiters.clear();
		this.triggers.stop();
		this.workAbort.abort();
		this.closeoutAbort.abort();
		await Promise.allSettled([...this.activeHandles.values()].map(({ handle }) => handle.close()));
		this.cleanupRunContainers();
		this.worktrees.cleanupDetachedWorktrees();
		await this.scheduler.dispose();
		await this.mcp.close();
	}

	private updateAgentStatus(agentId: string, status: AgentRecord["status"], reason?: string): void {
		const existing = this.store.get("agents", agentId);
		if (!existing) return;
		const { next, changed } = transitionAgentRecord(existing, {
			type: "set_status",
			status,
			reason,
			now: Date.now(),
		});
		if (!changed) return;
		this.bus.save("agents", next, agentId);
		this.bus.emit(this.runId, "agent.status", { status: next.status, reason: next.statusReason }, agentId);
	}

	private chargeBudget(
		agentId: string | undefined,
		driverId: string | undefined,
		tokens?: number,
		usd?: number,
		units?: Record<string, number>,
		usage?: UsageRecord,
		model?: string,
	): void {
		const spent = { ...this.currentRun.spent };
		if (tokens) spent.tokens = (spent.tokens ?? 0) + tokens;
		if (usd) spent.usd = (spent.usd ?? 0) + usd;
		if (units) {
			for (const [k, v] of Object.entries(units)) spent[k] = (spent[k] ?? 0) + v;
		}
		this.currentRun = { ...this.currentRun, spent, updatedAt: Date.now() };
		this.bus.save("runs", this.currentRun);
		if (agentId) {
			const ag = this.store.get("agents", agentId);
			if (ag) {
				const aSpent = { ...ag.spent };
				if (tokens) aSpent.tokens = (aSpent.tokens ?? 0) + tokens;
				if (usd) aSpent.usd = (aSpent.usd ?? 0) + usd;
				this.store.put("agents", { ...ag, spent: aSpent, updatedAt: Date.now() });
			}
		}
		this.bus.emit(
			this.runId,
			"budget.charged",
			{
				agentId,
				driverId,
				model,
				tokens,
				inputTokens: usage?.inputTokens,
				outputTokens: usage?.outputTokens,
				cachedTokens: usage?.cachedTokens,
				cacheWriteTokens: usage?.cacheWriteTokens,
				reasoningTokens: usage?.reasoningTokens,
				cacheReadReported: usage?.cacheReadReported,
				cacheWriteReported: usage?.cacheWriteReported,
				reasoningReported: usage?.reasoningReported,
				usd,
				units,
			},
			agentId,
		);

		// CLI usage can arrive only when a turn ends. Preserve the full charge, cancel
		// exploration work already in flight, and arm the closeout grace window for adjudication/merge/verification.
		const tokenCap = this.currentRun.budget.tokens;
		if (tokenCap !== undefined && tokenCap > 0 && (spent.tokens ?? 0) >= tokenCap && !this.workAbort.signal.aborted) {
			this.enterCloseoutPhase(`Token budget reached (${spent.tokens} / ${tokenCap})`);
		}
	}
}
