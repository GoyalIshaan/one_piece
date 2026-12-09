import type { EventBus } from "./events.ts";
import type { Exclusive, JsonSchema, Role, ToolDefinition, UsageRecord } from "./types.ts";

export type DriverKind =
	| "codex-app-server"
	| "codex-exec"
	| "claude-cli"
	| "grok-acp"
	| "grok-cli"
	| "agy-acp"
	| "gemini-acp"
	| "gemini-cli"
	| "pi-in-process";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";

export const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

/** Clamp a requested reasoning effort to the closest supported effort level (preferring <= requested, else lowest supported). */
export function clampReasoningEffort(
	requested: ReasoningEffort | undefined,
	supported?: readonly ReasoningEffort[],
): ReasoningEffort | undefined {
	if (!requested) return undefined;
	if (!supported || supported.length === 0) return requested;
	if (supported.includes(requested)) return requested;
	const reqIdx = REASONING_EFFORT_ORDER.indexOf(requested);
	const ranked = supported
		.map((e) => ({ e, idx: REASONING_EFFORT_ORDER.indexOf(e) }))
		.filter((x) => x.idx >= 0)
		.sort((a, b) => a.idx - b.idx);
	if (!ranked.length) return supported[0];
	const atOrBelow = ranked.filter((x) => x.idx <= reqIdx);
	return (atOrBelow.at(-1) ?? ranked[0])!.e;
}

/** Bump a reasoning effort one step higher (clamped to supported levels if given). */
export function escalateReasoningEffort(
	current: ReasoningEffort | undefined,
	supported?: readonly ReasoningEffort[],
): ReasoningEffort {
	const baseIdx = current ? REASONING_EFFORT_ORDER.indexOf(current) : 1; // default from medium -> high
	const next = REASONING_EFFORT_ORDER[Math.min(REASONING_EFFORT_ORDER.length - 1, Math.max(0, baseIdx) + 1)]!;
	return clampReasoningEffort(next, supported) ?? next;
}

export interface DriverModelProfile {
	provider?: string;
	contextWindow?: number;
	quotaBurn?: string;
	approxCostTier?: string;
	speed?: string;
	strengths?: readonly string[];
	weaknesses?: readonly string[];
}

export type QuotaErrorClass =
	| { kind: "transient_rpm"; retryAfterMs?: number; raw: string }
	| { kind: "window_exhausted"; resetAtMs?: number; raw: string }
	| { kind: "hard_auth_or_cap"; reason: string; raw: string };

export interface McpConnectionInfo {
	url: string;
	token: string;
	serverName: string;
	toolNames?: string[];
	stdioBridgePath?: string;
}

export interface DriverCapabilities {
	supportsSteer: boolean;
	supportsResume: boolean;
	supportsOutputSchema: boolean;
	supportsMcpHttp: boolean;
}

export type DriverTier = "sidekick" | "standard" | "frontier";

export interface CompactionEvent {
	strategy: "micro" | "anchor";
	beforeTokens: number;
	afterTokens: number;
	prunedCount: number;
	compactionCount: number;
}

export interface WorkerCompactionPolicy {
	/** Context-window fraction at which Tier 1 compaction fires (default 0.70). */
	watermarkFraction?: number;
	/** Keep the most recent N turns verbatim during micro-compaction (default 6). */
	keepRecentTurns?: number;
	/** Minimum tool-result bytes eligible for micro-compaction spillover (default 1024). */
	minPruneBytes?: number;
	/** After this many compactions in one session, signal Tier 2 Clean-Slate Handoff (default 2). */
	maxCompactionsBeforeHandoff?: number;
	/** Acceptance criteria & owned paths pinned verbatim into structured compaction anchors. */
	pinnedChecklist?: string[];
	/** Artifact store hook used to spill pruned tool outputs losslessly. */
	spillArtifact?: (label: string, content: string) => { id: string; sha256: string };
	/** Callback invoked whenever Tier 1 compaction runs. */
	onCompacted?: (event: CompactionEvent) => void;
}

export interface WorkerSpawnSpec {
	runId: string;
	agentId: string;
	role: Role;
	workspace: string;
	systemPrompt?: string;
	model?: string;
	/** Optional reasoning effort override for this worker session. */
	effort?: ReasoningEffort;
	maxTurns?: number;
	readOnly?: boolean;
	/** Stable prefix key for KV prompt caching (defaults to role/agent key). */
	cacheKeyPrefix?: string;
	/** Optional Tier 1/2 context compaction policy (used by in-process drivers). */
	compaction?: WorkerCompactionPolicy;
	/** Local MCP bus coordinates for external CLI workers. */
	mcp?: McpConnectionInfo;
	/** Direct tool definitions for in-process drivers (PiInProcessDriver). */
	tools?: ToolDefinition[];
	/** Paths this worker process (and any child commands) must be kernel-blocked from reading (e.g. hidden grader / sibling private shards). */
	deniedReadPaths?: readonly string[];
	/** Disable outbound internet access for worker tool invocations (offline sandbox / eval integrity). */
	networkOff?: boolean;
	/** Resume an existing vendor CLI session id if supported. */
	resumeSessionId?: string;
	/** Optional per-agent JSON drop-file path for opt-in Claude PostToolUse Push-Ledger injection (inert when unset). */
	ledgerHookFile?: string;
	/** Optional event hook for streaming tool/text activity into TriggerEngine. */
	onActivity?: (event: WorkerActivityEvent) => void;
}

export type WorkerActivityEvent =
	| { type: "session"; sessionId: string; model?: string }
	| { type: "heartbeat"; kind?: "thought" | "usage" }
	| {
		type: "api_usage";
		inputTokens?: number;
		cachedTokens?: number;
		cacheWriteTokens?: number;
		outputTokens?: number;
		reasoningTokens?: number;
		totalTokens?: number;
		compacted?: boolean;
	}
	| { type: "text"; delta: string }
	| { type: "tool_call"; name: string; callId?: string; argsPreview?: string; isMcp?: boolean }
	| { type: "tool_result"; name: string; callId?: string; isError?: boolean; outputPreview?: string; durationMs?: number; isMcp?: boolean }
	| { type: "error"; message: string };

export interface WorkerWorkspaceSnapshot {
	readonly headSha?: string;
	readonly treeSha?: string;
	readonly wipSha?: string;
	readonly hasEdits: boolean;
}

interface WorkerTurnBase {
	finalText: string;
	sessionId?: string;
	model?: string;
	usage?: UsageRecord;
	/** Automatically captured by SwarmOS on every write-worker turn exit/interruption. */
	workspaceSnapshot?: WorkerWorkspaceSnapshot;
}

export type WorkerTurnResult = WorkerTurnBase & Exclusive<
	| {
		readonly status: "completed" | "yielded" | "interrupted";
		/** Set when Tier 1 compaction hit its rollover limit and Tier 2 Clean-Slate Handoff is advised. */
		readonly needsHandoff?: boolean;
		/** Structured negative results captured during the turn/compaction for clean-slate handoffs. */
		readonly failedApproaches?: string[];
	}
	| {
		readonly status: "rate_limited";
		readonly quotaError: QuotaErrorClass;
		readonly error: string;
		readonly failedApproaches?: string[];
	}
	| {
		readonly status: "failed";
		readonly error: string;
		readonly needsHandoff?: boolean;
		readonly failedApproaches?: string[];
	}
>;

export interface WorkerSession {
	readonly driverId: string;
	readonly sessionId?: string;
	runTurn(
		prompt: string,
		opts?: { signal?: AbortSignal; outputSchema?: JsonSchema; timeoutMs?: number },
	): Promise<WorkerTurnResult>;
	steer?(message: string): Promise<void>;
	interrupt?(): Promise<void>;
	close(): Promise<void>;
}

interface DriverHealthBase {
	readonly driverId: string;
	readonly kind: DriverKind;
	readonly version?: string;
	readonly binaryPath?: string;
}

/**
 * Exhaustive driver health check result:
 * - Unhealthy (`ok: false`) drivers MUST always provide a non-empty diagnostic `detail`.
 */
export type DriverHealth = DriverHealthBase & Exclusive<
	| { readonly ok: true; readonly detail?: string }
	| { readonly ok: false; readonly detail: string }
>;

interface QuotaDriverStatusBase {
	readonly driverId: string;
	readonly kind: DriverKind;
	readonly running: number;
	readonly waiting: number;
	readonly effectiveLimit?: number;
}

/**
 * Exhaustive runtime quota status snapshot per driver:
 * - ONLY `state: "cooldown"` carries `cooldownUntil`; `healthy` and `drained` cannot leak stale timestamps.
 */
export type QuotaDriverStatus = QuotaDriverStatusBase & Exclusive<
	| { readonly state: "healthy" }
	| { readonly state: "cooldown"; readonly cooldownUntil: number }
	| { readonly state: "drained" }
>;

export interface WorkerDriver {
	readonly id: string;
	readonly kind: DriverKind;
	readonly capabilities: DriverCapabilities;
	healthCheck(): Promise<DriverHealth>;
	spawn(spec: WorkerSpawnSpec): Promise<WorkerSession>;
}

export interface DriverConfig {
	id: string;
	kind: DriverKind;
	/** Capability/cost tier used for cache-free escalation & sidekick delegation (default "standard"). */
	tier?: DriverTier;
	/** Executable override (defaults to `codex`, `grok`, `gemini`). */
	binary?: string;
	/** Default model ID for this driver (optional; uses CLI default if omitted). */
	model?: string;
	/** Optional model prefix for suffix-encoded effort drivers like `agy-acp` (e.g. `gemini-4-neon` + `high` -> `gemini-4-neon-high`). */
	modelPrefix?: string;
	/** Optional lighter/faster model ID used automatically for serial critical-path orchestrator roles (`planner`, `integrator`, `root`) when no explicit model override is passed. */
	orchestratorModel?: string;
	/** Default reasoning effort for this driver (e.g. `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). */
	effort?: ReasoningEffort;
	/** Optional lighter/faster reasoning effort for critical-path orchestrator roles (`planner`, `root`). */
	orchestratorEffort?: ReasoningEffort;
	/** Supported reasoning effort levels for clamping dynamic effort requests. */
	supportedEfforts?: readonly ReasoningEffort[];
	/** Structured capability, cost, and strength/weakness profile exposed to planners/directors and telemetry. */
	profile?: DriverModelProfile;
	/** Max concurrent workers allowed on this subscription/provider (default 2 for subs in fixed mode; initial floor in physics mode). */
	maxConcurrent?: number;
	/** Optional hard upper ceiling on concurrent workers even under physics AIMD scaling. */
	hardMaxConcurrent?: number;
	/** Per-driver concurrency mode override ("physics" | "fixed"). */
	concurrencyMode?: "physics" | "fixed";
	/** Keep consumer subscription billing by unsetting API key env vars (default true for CLIs). */
	subscriptionMode?: boolean;
	/** Isolate CLI workers from personal MCPs, plugins, hooks, and ambient skills (default true for CLIs). */
	cleanWorkerEnv?: boolean;
	/** For `pi-in-process`: underlying pi-ai provider id (e.g. `openrouter`, `openai`, `sim`). */
	provider?: string;
	/** Relative preference weight when routing within a role pool. */
	weight?: number;
	/** Extra CLI flags appended if needed. */
	extraArgs?: string[];
}

export interface DriverPoolSelection {
	driver: WorkerDriver;
	release: () => void;
	/** Temporarily yield concurrency permit while a parent Planner sleeps in `await_agents` (prevents recursive deadlock). */
	park?: () => void;
	/** Re-claim concurrency permit after waking from `await_agents`. */
	unpark?: () => void;
	/** Milliseconds spent waiting for a concurrency permit. */
	waitedMs?: number;
}

export interface QuotaPoolRouter {
	attachBus?(bus: EventBus, runId: string): void;
	drivers(): WorkerDriver[];
	getDriver(id: string): WorkerDriver | undefined;
	getDriverTier?(driverId: string): DriverTier;
	getDriverConfig?(driverId: string): DriverConfig | undefined;
	healthCheckAll(): Promise<DriverHealth[]>;
	/** Acquire a healthy driver for a role, respecting concurrency permits, tiers, cooldowns, and cross-provider avoidance. */
	acquireForRole(
		role: Role,
		opts?: {
			preferredDriverId?: string;
			avoidDrivers?: readonly string[];
			minTier?: DriverTier;
			maxTier?: DriverTier;
			/** Prefer drivers whose `capabilities.supportsOutputSchema` is true (graceful fallback unless `strictCapabilities` is true). */
			requireOutputSchema?: boolean;
			/** If true, throw rather than silently falling back to a driver lacking requested capabilities. */
			strictCapabilities?: boolean;
			/** Prefer fast in-process API drivers (`kind === "pi-in-process"`) when registered for this role (e.g. planner/reviewer). */
			preferInProcess?: boolean;
			/** Prefer low-latency interactive orchestration drivers (supportsSteer/supportsOutputSchema + lowest observed EMA turn latency). */
			preferFastOrchestrator?: boolean;
			signal?: AbortSignal;
		},
	): Promise<DriverPoolSelection>;
	/** Record a classified rate-limit or auth error against a driver. */
	reportQuotaError(driverId: string, error: QuotaErrorClass): void;
	/** Clear cooldown state after a successful turn. */
	reportSuccess(driverId: string): void;
	/** Record observed turn latency (ms) so critical-path roles can route around high-latency deep-reasoning stragglers. */
	reportTurnLatency?(driverId: string, durationMs: number): void;
	/** Current quota/cooldown status snapshot for all registered drivers. */
	status(): QuotaDriverStatus[];
}
