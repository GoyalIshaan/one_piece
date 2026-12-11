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
import { materializeToolSchemas, McpBusServer } from "@one-piece/mcp-bus";
import {
	type FamilyMetaInfo,
	SwarmRedditService,
} from "@one-piece/module-reddit";
import { LocalSecretBroker, type SecretSpec } from "@one-piece/module-secrets";
import { type PoolConfig, Scheduler } from "@one-piece/scheduler";
import { BudgetClockController } from "./budget-clock.ts";
import { CloseoutController } from "./closeout.ts";
import { RunControlController } from "./control-plane.ts";
import {
	buildDeterministicFieldGuide,
	DEFAULT_FIELD_GUIDE_MAX_LINES,
	enforceLineBudget,
	mirrorFieldGuideToWorktree,
	probeWorkspaceEnvironment,
	writeFieldGuideFile,
} from "./field-guide.ts";
import { AgentInboxRouter } from "./inbox-router.ts";
import { IntegrationPipeline } from "./integration.ts";
import { type ActiveHandleEntry, buildDefaultToolsFor, type SpawnedChildEntry } from "./os-tools.ts";
import { type BoardPushController, PushFeedController } from "./push-feed.ts";
import { PushLedgerController } from "./push-ledger.ts";
import { FileSkillRegistry } from "./skills.ts";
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
	private readonly budgetClock: BudgetClockController;
	private readonly inbox: AgentInboxRouter;
	private readonly unsubBestPointer: () => void;
	private readonly unsubBoardInbox: () => void;
	private readonly reservePct: number;
	private readonly wallSeconds?: number;
	private readonly activeSeconds?: number;
	private readonly closeoutGraceMs: number;
	private readonly runDeniedReadPaths: readonly string[];
	private readonly startedAt: number;
	private readonly familyResolvers = new Set<{
		resolveFamilyMeta?: (subtreeId: string) => FamilyMetaInfo | undefined;
		resolveSubtreeByChannel?: (channel: string) => string | undefined;
	}>();
	private readonly recentToolsByAgent = new Map<string, Array<{ ts: number; tool: string; isError?: boolean }>>();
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
	private readonly spawnedChildren = new Map<string, SpawnedChildEntry>();
	private readonly activeHandles = new Map<string, ActiveHandleEntry>();
	private readonly workAbort = new AbortController();
	private readonly closeoutAbort = new AbortController();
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
		this.inbox = new AgentInboxRouter({
			runId: this.runId,
			bus: this.bus,
			store: this.store,
			getActiveTarget: (id) => {
				const a = this.activeHandles.get(id);
				return a ? { handle: a.handle, isParked: a.isParked } : undefined;
			},
			getPushController: () => this.pushLedger,
		});
		this.controlMode = cfg.controlMode ?? "research";
		this.control = new RunControlController({
			runId: this.runId,
			runDir: this.runDir,
			mode: this.controlMode,
			store: this.store,
			bus: this.bus,
			onPause: () => {
				this.budgetClock.setHumanPaused(true);
			},
			onResume: () => {
				this.budgetClock.setHumanPaused(false);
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
						if (this.inbox.hasWaiters(recipientId)) {
							this.inbox.enqueueDelivery(recipientId, { kind: "mention", post });
							this.pushLedger.markSeen(recipientId, [post.id]);
						}
					} else {
						this.inbox.enqueueDelivery(recipientId, { kind: "mention", post });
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
					this.inbox.enqueueDelivery(recipientId, { kind: "dm", dm });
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
		this.budgetClock = new BudgetClockController({
			startedAt: this.startedAt,
			reservePct: this.reservePct,
			wallSeconds: this.wallSeconds,
			activeSeconds: this.activeSeconds,
			closeoutGraceMs: this.closeoutGraceMs,
			onClosingReserve: (reason, pct) => this.enterClosingReserve(reason, pct),
			onHardLimit: (reason) => this.enterCloseoutPhase(reason),
			onCloseoutGraceExpired: (reason) => {
				if (!this.closeoutAbort.signal.aborted) {
					this.closeoutAbort.abort(new Error(reason));
				}
			},
		});
	}

	private enterCloseoutPhase(reason: string): void {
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
		this.budgetClock.expireAndArmCloseoutGrace(this.closeoutAbort.signal.aborted);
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

	private trackProviderWait<T>(fn: () => Promise<T>): Promise<T> {
		return this.budgetClock.trackProviderWait(fn);
	}

	private beginActiveTurn(agentId: string): () => { grossMs: number; execMs: number; parkedMs: number } {
		const t0 = Date.now();
		const active = this.activeHandles.get(agentId);
		if (active) {
			active.activeTurnStartedAt = t0;
			active.currentTurnParkedWaitMs = 0;
		}
		this.budgetClock.onTurnStarted();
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
			this.budgetClock.onTurnEnded(execMs);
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
			active.handle.selection.park?.();
			this.budgetClock.onTurnParked();
		}
		try {
			return await fn();
		} finally {
			if (active && !alreadyParked) {
				const delta = Math.max(0, Date.now() - t0);
				active.isParked = false;
				active.parkedSinceMs = undefined;
				active.currentTurnParkedWaitMs += delta;
				active.handle.selection.unpark?.();
				this.budgetClock.onTurnUnparked(delta);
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

	deliverSteer(
		fromAgentId: string,
		targetAgentId: string,
		opts: { steerType: SteerType; body: string; sourcePostId?: string },
	): string {
		return this.inbox.deliverSteer(fromAgentId, targetAgentId, opts);
	}

	drainIncomingMessages(
		agentId: string,
		via: "mcp_piggyback" | "await_wakeup" | "native_steer" = "mcp_piggyback",
	): IncomingAgentEnvelope[] {
		return this.inbox.drainIncomingMessages(agentId, via);
	}

	waitForIncomingMessage(agentId: string, signal?: AbortSignal): Promise<IncomingAgentEnvelope[]> {
		return this.inbox.waitForIncomingMessage(agentId, signal);
	}

	private wrapToolsWithInboxPiggyback(agentId: string, tools: ToolDefinition[]): ToolDefinition[] {
		return this.inbox.wrapToolsWithInboxPiggyback(agentId, tools);
	}

	private activeElapsedMs(): number {
		return this.budgetClock.activeElapsedMs();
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
		return this.budgetClock.remainingWallMs(this.control.totalPausedMs);
	}

	remainingActiveMs(): number | undefined {
		return this.budgetClock.remainingActiveMs();
	}

	totalWaitedMs(): number {
		return this.budgetClock.totalProviderWaitedMs;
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
		return buildDefaultToolsFor(
			{
				runId: this.runId,
				runDir: this.runDir,
				bus: this.bus,
				store: this.store,
				worktrees: this.worktrees,
				artifacts: this.artifacts,
				reddit: this.reddit,
				board: this.board,
				scheduler: this.scheduler,
				secrets: this.secrets,
				trust: this.trust,
				skills: this.skills,
				dmsMode: this.dmsMode,
				boardPushMode: this.boardPushMode,
				pushFeed: this.pushFeed,
				networkOffWorkers: this.networkOffWorkers,
				allowDockerSocket: this.allowDockerSocket,
				runDeniedReadPaths: this.runDeniedReadPaths,
				workAbort: this.workAbort,
				closeoutSignal: this.closeoutAbort.signal,
				spawnedChildren: this.spawnedChildren,
				activeHandles: this.activeHandles,
				recentToolsByAgent: this.recentToolsByAgent,
				hasNonDefaultComputePools: () => this.hasNonDefaultComputePools(),
				isInCloseoutReserve: () => this.isInCloseoutReserve(),
				readyTasks: () => this.readyTasks(),
				createTask: (input) => this.createTask(input),
				nominate: (findingId, revision, auto) => this.nominate(findingId, revision, auto),
				spawnWorker: (req) => this.spawnWorker(req),
				deliverSteer: (fromId, targetId, o) => this.deliverSteer(fromId, targetId, o),
				waitForIncomingMessage: (agentId, signal) => this.waitForIncomingMessage(agentId, signal),
				withParkedWait: (agentId, fn) => this.withParkedWait(agentId, fn),
				pollControl: () => this.pollControl(),
				waitIfPaused: (signal) => this.waitIfPaused(signal),
				resolveAllowedSpawnTopologies: (explicit) => this.resolveAllowedSpawnTopologies(explicit),
				runSubTopology: (req) => this.runSubTopology(req),
			},
			role,
			opts,
		);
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
				worker_compute_ms: this.budgetClock.totalWorkerActiveMs,
				waited_ms: this.budgetClock.totalProviderWaitedMs,
				provider_waited_ms: this.budgetClock.totalProviderWaitedMs,
				parked_waited_ms: this.budgetClock.totalParkedWaitMs,
			},
			updatedAt: Date.now(),
		};
		this.bus.save("runs", this.currentRun);
		this.bus.emit(this.runId, "run.finished", {
			status: outcome.status,
			reason: outcome.summary,
			activeMs: this.activeElapsedMs(),
			workerComputeMs: this.budgetClock.totalWorkerActiveMs,
			waitedMs: this.budgetClock.totalProviderWaitedMs,
			providerWaitedMs: this.budgetClock.totalProviderWaitedMs,
			parkedWaitedMs: this.budgetClock.totalParkedWaitMs,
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

	private clearWallBudgetTimers(): void {
		this.budgetClock.dispose();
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
		this.inbox.clearWaiters();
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
