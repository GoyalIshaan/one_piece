// Canonical contracts for Layer E (`@one-piece/eval-lab`).
// Zero Pi imports, zero external npm dependencies, and zero coupling to v1 or v2 engine internals.

export type TaskFamily = "coupled-swe" | "info-routing" | "scalar-optimization" | "mixed-phase";

export type BenchmarkTier = "proxy" | "long-horizon";

export type ControlRung = "solo" | "silent_bon" | "scripted_dag" | "swarm";

export type BudgetMode = "tokens" | "active_runtime" | "wall_clock";

export type EvalSandboxProfile = "eval-offline" | "eval-isolated-shards";

export type HarnessFaultCode =
	| "TOKEN_LEDGER_MISMATCH"
	| "SILENT_PATCH_NOOP"
	| "SANDBOX_BREACH"
	| "STALE_VERDICT_APPLIED"
	| "ORPHAN_ACTIVE_AGENT"
	| "MISSING_TERMINAL_EVENT"
	| "DUPLICATE_JOB_CHARGE"
	| "PROVIDER_AUTH_FAILURE"
	| "RUNNER_CRASH";

export interface HarnessFault {
	code: HarnessFaultCode;
	message: string;
	seq?: number;
}

export interface RunBudget {
	tokens?: number;
	usd?: number;
	wallClockMs?: number;
	/** Wait-excluded active execution budget in ms (excludes permit/cooldown/backoff wait). */
	activeRuntimeMs?: number;
	cpuSeconds?: number;
}

export interface SeatSpec {
	readonly index: number;
	readonly handle: string;
	/** Private read-only shard directory exclusively readable by this seat. */
	readonly privateDir: string;
	/** Relative deliverable path inside the workspace produced by this seat (e.g. `submissions/seat_0.json`). */
	readonly outputPath: string;
	/** Multi-peer coordinated prompt for this seat. */
	readonly prompt: string;
	/** Single-seat / no-communication prompt for solo or silent_bon runs. */
	readonly soloPrompt: string;
}

export interface PreparedTask {
	taskId: string;
	seed: number;
	n: number;
	options: Record<string, string>;
	workspaceDir: string;
	hiddenDir: string;
	/** First-class per-seat specification for privately sharded / asymmetric-information tasks. */
	seats?: readonly SeatSpec[];
	/** Per-seat private shard directories for asymmetric-information tasks (derived alias of `seats`). */
	privateShards?: readonly string[];
	/** Optional task-specific per-seat prompt instructions for multi-peer runs (derived alias of `seats`). */
	seatPrompts?: readonly string[];
	/** Optional task-specific prompt instructions for a single-seat / solo run on a sharded task (derived alias of `seats`). */
	soloSeatPrompts?: readonly string[];
	goal: string;
	rubric?: string;
	fixtureSha256: string;
	graderSha256: string;
	incumbentScore?: number;
	/** Optional known analytical / theoretical optimum ceiling for grading Bound Analyst calibration (never exposed to agents). */
	theoreticalCeiling?: number;
	/** Additional kernel-denied read paths beyond `hiddenDir` (e.g. canonical MLE-bench `prepared/private/` source dir). */
	extraDeniedReadPaths?: readonly string[];
	/** Allow workers to talk to the local Docker daemon Unix socket for offline container execution (`./.eval-exec`). */
	allowDockerSocket?: boolean;
	sandboxProfile: EvalSandboxProfile;
}

export interface GradeReport {
	passed: boolean;
	/** Normalized [0, 1] when bounded, or continuous objective for optimization tasks. */
	score: number;
	customMetrics: Record<string, number | string | boolean>;
	details: string;
}

export interface PublicCheckResult {
	passed: boolean;
	score: number;
	details: string;
}

export interface EvalTask {
	readonly id: string;
	readonly title: string;
	readonly family: TaskFamily;
	readonly tier?: BenchmarkTier;
	readonly supportedN: readonly number[];
	readonly defaultOptions?: Record<string, string>;
	readonly higherIsBetter?: boolean;
	/** True for strict Docker-only external benchmarks (skips redundant 8-container mock auto-calibration during `runCampaign`). */
	readonly requiresDocker?: boolean;

	prepare(ctx: {
		seed: number;
		n: number;
		options: Record<string, string>;
		workDir: string;
		hiddenDir: string;
	}): Promise<PreparedTask>;

	/**
	 * Public-only check available to online verifiers and `silent_bon` selection.
	 * MUST NEVER read `hiddenDir` or hidden ground-truth answer keys.
	 */
	publicCheck?(ctx: {
		artifactDir: string;
		seed: number;
		n: number;
		options: Record<string, string>;
		signal?: AbortSignal;
	}): Promise<PublicCheckResult>;

	grade(ctx: {
		artifactDir: string;
		hiddenDir: string;
		seed: number;
		n: number;
		options: Record<string, string>;
	}): Promise<GradeReport>;

	/**
	 * Optional deterministic seat assembler for privately sharded tasks (used by `silent_bon`
	 * and generic sharded runners instead of hardcoding file paths in the runner).
	 */
	assembleSeats?(ctx: {
		baseWorkspaceDir: string;
		seats: readonly SeatSpec[];
		seatArtifactDirs: readonly (string | undefined)[];
		outDir: string;
		seed: number;
		n: number;
		options: Record<string, string>;
	}): Promise<{ assembledCount: number }>;

	/**
	 * Produce a known-good reference artifact in `outDir` using `hiddenDir`.
	 * Used exclusively by the zero-cost calibration gate (never exposed to agents).
	 */
	buildReferenceArtifact?(ctx: {
		prepared: PreparedTask;
		outDir: string;
	}): Promise<void>;

	/**
	 * Produce a deliberately broken/naive-merge artifact in `outDir` for calibration.
	 * Returns `false` if semantic interference is disabled for the current options (e.g. `coupling=low`).
	 */
	buildSemanticInterferenceArtifact?(ctx: {
		prepared: PreparedTask;
		outDir: string;
	}): Promise<boolean | void>;
}

export type AgentRoleCategory = "worker" | "coordinator" | "reviewer" | "refinery";

export interface CanonicalEvent {
	seq: number;
	ts: number;
	runId: string;
	type: string;
	agentId?: string;
	role?: AgentRoleCategory;
	causalParents?: readonly string[];
	idempotencyKey?: string;
	data: Record<string, unknown>;
}

export interface CandidateSnapshot {
	id: string;
	agentId: string;
	dir: string;
	sha256: string;
	atTokens: number;
	atWallMs: number;
	acceptedByVerifier: boolean;
	revision?: number;
	findingId?: string;
}

export interface HarnessRunSpec {
	runId: string;
	runDir: string;
	dbPath: string;
	taskId: string;
	seed: number;
	goal: string;
	rubric?: string;
	workspaceDir: string;
	/** First-class per-seat specifications for privately sharded tasks. */
	seats?: readonly SeatSpec[];
	privateShards?: readonly string[];
	seatPrompts?: readonly string[];
	soloSeatPrompts?: readonly string[];
	/** Assigned seat index (0-based) for single-seat runs on sharded tasks. */
	seatIndex?: number;
	/** Total seat count of the prepared task instance (may exceed swarmSize for solo arms). */
	totalSeats?: number;
	hiddenDenyPaths: readonly string[];
	/** Allow workers to talk to the local Docker daemon Unix socket for offline container execution (`./.eval-exec`). */
	allowDockerSocket?: boolean;
	controlRung: ControlRung;
	topology?: string;
	swarmSize: number;
	budget: RunBudget;
	budgetMode: BudgetMode;
	autoNominate: boolean;
	sandboxProfile: EvalSandboxProfile;
	taskOptions?: Record<string, string>;
	/** Optional run-level DM exposure policy ("none" disables private dm_send/dm_inbox across the run). */
	dmsMode?: "none" | "read-write";
	/** Optional run-level board notification mode ("off" default; "push-ledger" = Arm B; "jev-feed" = Arm C). */
	boardPushMode?: "off" | "push-ledger" | "jev-feed";
	/** Optional cadence/budget/relevance overrides when `boardPushMode !== "off"`. */
	boardPushConfig?: {
		intervalMs?: number;
		localToolStreakThreshold?: number;
		minGapMs?: number;
		maxPushesPerTurn?: number;
		maxItemsPerPush?: number;
		maxBytesPerPush?: number;
		allowCheckpointResume?: boolean;
		feedInterruptDelivery?: "hybrid" | "nudge_only" | "pop_push";
		feedBatchSize?: number;
		feedMinToolsBeforeNudge?: number;
		feedQueueThreshold?: number;
		feedUrgentThreshold?: number;
		feedMaxQueuePerAgent?: number;
		feedSeedOnSpawn?: boolean;
		feedJevChunkSize?: number;
	};
	/** Optional per-role reasoning effort overrides (e.g. `{ planner: "medium", worker: "high" }`). */
	effortPolicyByRole?: Record<string, string>;
	/** Optional counterfactual injection applied at start or fork point. */
	injectedPrompt?: string;
}

export type ReceiptNomination =
	| {
		readonly nominatedArtifactDir: string;
		readonly nominatedSha256: string;
		readonly nominatedAtTokens?: number;
		readonly nominatedAtWallMs?: number;
		readonly autoNominated: boolean;
		readonly partialFallback?: boolean;
	}
	| {
		readonly nominatedArtifactDir?: never;
		readonly nominatedSha256?: never;
		readonly nominatedAtTokens?: never;
		readonly nominatedAtWallMs?: never;
		readonly autoNominated: false;
		readonly partialFallback?: never;
	};

export type HarnessRunReceipt = {
	readonly runId: string;
	readonly status: "done" | "stopped" | "failed" | "timeout";
	readonly candidateSnapshots: readonly CandidateSnapshot[];
	readonly harnessFaults: readonly HarnessFault[];
	readonly driverIds?: readonly string[];
	readonly modelIds?: readonly string[];
} & ReceiptNomination;

export interface HarnessAdapter {
	readonly name: string;
	run(spec: HarnessRunSpec, signal?: AbortSignal): Promise<HarnessRunReceipt>;
}

export interface AnytimePoint {
	atTokens: number;
	atWallMs: number;
	bestOfflineScore: number;
	nominatedScore: number;
	bestOfflinePassed: boolean;
	nominatedPassed: boolean;
}

export interface LossDecomposition {
	/** Gap between oracle/target ceiling and best candidate ever produced by any agent. */
	discoveryLoss: number;
	/** Gap between best candidate produced anywhere and the actually nominated artifact. */
	nominationLoss: number;
	/** Fraction of verifier-accepted submissions that failed the held-out grader. */
	falseCertificationRate: number;
	/** Tokens burned after the highest verified candidate was already achieved. */
	postOptimumTokens: number;
	/** Share of total tokens burned after the highest verified candidate. */
	stoppingWasteShare: number;
}

export interface TokenBreakdown {
	total: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheHitRate?: number;
	reasoning: number;
	/** Explicit tri-state reporting indicators distinguishing "reported 0" from "provider omitted field". */
	cacheReadReported?: boolean;
	cacheWriteReported?: boolean;
	reasoningReported?: boolean;
	/** True uncached input tokens (`effectiveInput - cacheRead`), properly handling CLI inclusive vs Pi split reporting. */
	freshInput?: number;
	/** Sum of `effectiveInput` across all turns (true cumulative KV attention footprint). */
	cumulativeContextTokens?: number;
	/** `freshInput` tokens burned on turns immediately following an explicit compaction, inferred CLI silent compaction, or handoff. */
	postCompactionCacheMissTokens?: number;
	peakInputPerCall: number;
	estimatedUsd: number;
	byRole: Record<AgentRoleCategory, number>;
	byCategory: {
		work: number;
		coordination: number;
		verification: number;
		other: number;
	};
	coordinationTokenShare: number;
}

export interface TimeComputeBreakdown {
	wallClockMs: number;
	llmWaitMs: number;
	quotaWaitMs: number;
	/** Wait-excluded macro active runtime reported by SwarmOS (ms). */
	activeMs?: number;
	/** Sum of actual unparked execution time across all agents (ms). */
	workerComputeMs?: number;
	/** Cumulative provider permit / cooldown / retry backoff wait time (ms). */
	providerWaitMs?: number;
	/** Cumulative parked wait time across all agents (evo_await, await_agents, board_wait) (ms). */
	parkedWaitMs?: number;
	/** Per-agent separated execution vs provider-wait vs parked-wait timing breakdown (covers every role). */
	byAgentTiming?: Record<string, {
		role: string;
		handle?: string;
		execMs: number;
		providerWaitMs: number;
		parkedWaitMs: number;
		turns: number;
	}>;
	toolExecMs: number;
	graderComputeMs: number;
	cpuSeconds: number;
	gpuSeconds: number;
	timeToFirstValidMs: number | null;
	timeToNominationMs: number | null;
}

export interface SwarmDynamics {
	swarmSize: number;
	agentCount: number;
	avgParallelism: number;
	peakParallelism: number;
	modelCalls: number;
	modelErrors: number;
	toolCalls: number;
	toolErrors: number;
	toolErrorRate: number;
	toolCallsByName: Record<string, number>;
	messageCount: number;
	messageBytes: number;
	compactions: number;
	/** CLI black-box compactions detected via sharp per-agent input shrink + cache-hit crash without an explicit compaction event. */
	inferredSilentCompactions?: number;
	artifactReads: number;
	stallDetections: number;
	failoverCount: number;
	skillsLoaded?: number;
	codemodeExecutions?: number;
}

export interface ReproducibilityEnvelope {
	harnessAdapter: string;
	topology: string;
	controlRung: ControlRung;
	budgetMode: BudgetMode;
	budget: RunBudget;
	seed: number;
	armOrderIndex: number;
	fixtureSha256: string;
	graderSha256: string;
	harnessGitSha: string;
	dirtyDiffSha: string;
	driverIds: readonly string[];
	modelIds: readonly string[];
}

export interface AnytimeMetrics {
	/** Normalized Area Under the Learning Curve (nominated score integrated over token budget, [0, 1]). */
	aulcTokens: number;
	/** Normalized Area Under the Learning Curve (best-offline score integrated over token budget, [0, 1]). */
	aulcBestOfflineTokens: number;
	/** Anytime Nomination Lag = max(0, aulcBestOfflineTokens - aulcTokens). */
	anytimeNominationLag: number;
	/** Normalized Area Under the Learning Curve (nominated score integrated over wall-clock budget, [0, 1]). */
	aulcWall: number;
	/** Cost-adjusted delivered efficiency: deliveredScore / max(0.1, tokens / 100_000). */
	scorePer100kTokens: number;
	/** Dollar-adjusted efficiency when estimatedUsd > 0. */
	scorePerUsd?: number;
}

export interface BoardMechanismTelemetry {
	postsTotal: number;
	postsGlobal: number;
	postsSubtree: number;
	promotedCount: number;
	promotionRate: number;
	avgPromotedNovelty?: number;
	avgPromotedBroadcastProb?: number;
	avgPromotedCrossoverProb?: number;
	citationCount: number;
	crossSubtreeCitations: number;
	/** Fraction of global/promoted posts later cited/replied/quoted by another subtree or peer. */
	citationYield: number;
	supersededCount: number;
	outdatedCount?: number;
	/** Swarm Reddit private direct messages sent (outside public channels). */
	dmCount?: number;
	/** Lightweight peer reactions (`useful`/`confirm`/`dispute`) recorded on public posts. */
	reactionCount?: number;
	/** Operational OS live steers delivered via `agent.steered` (outside board & DMs). */
	steerCount?: number;
	/** Estimated tokens written via `board_post` / `board_edit` / `board_react` arguments (`ceil(argBytes / 4)`). */
	boardWriteTokens?: number;
	/** Estimated tokens read via `board_search` / `board_visit` / `board_wait` responses (`ceil(resultBytes / 4)`). */
	boardReadTokens?: number;
	/** Estimated tokens read via personalized `board_feed` (0 in Plain Board / Push-Ledger arms). */
	feedReadTokens?: number;
	/** Exact estimated tokens injected via piggyback / forced push notifications on tool outputs (`ceil(notificationBytes / 4)`). */
	notificationTokensInjected?: number;
	/** Number of `board_search` / `board_wait` polls returning 0 hits. */
	emptyPollCount?: number;
	/** Fraction of `board_search` / `board_wait` polls returning 0 hits (`0..1`). */
	emptyPollRate?: number;
	/** Maximum consecutive non-board work turns for any agent before checking the board. */
	maxTunnelVisionStreak?: number;
	/** Median max consecutive non-board work-turn streak across agents with >= 3 turns. */
	medianTunnelVisionStreak?: number;
	/** Distinct non-author board posts surfaced to agents via `mcp.tool_result` (`returnedPostIds`) or `board.ledger_pushed`. */
	uniquePostsExposed?: number;
	/** Board notification mode active during this run ("off" | "push-ledger" | "jev-feed"). */
	boardPushMode?: "off" | "push-ledger" | "jev-feed";
	/** Total Arm B Push-Ledger deliveries (or Arm C feed notifications) emitted during this run. */
	ledgerPushCount?: number;
	/** Breakdown of Push-Ledger / Feed deliveries by delivery path (`mcp_piggyback`, `native_steer`, `claude_hook`, `checkpoint_resume`). */
	ledgerPushByVia?: Record<string, number>;
	/** Maximum consecutive non-board work calls without EITHER a board tool call OR a live push/feed notification. */
	maxUninformedStreak?: number;
	/** Arm C (`jev-feed`) posts routed through the personalized relevance router (excludes spawn seeds). */
	feedRoutedPosts?: number;
	/** Arm C (`jev-feed`) spawn-seeding passes run when new workers join mid-run. */
	feedSpawnSeedCount?: number;
	/** Arm C (`jev-feed`) exact Jev API decide() requests issued for feed routing & spawn seeding. */
	feedJevRequests?: number;
	/** Arm C (`jev-feed`) total Jev input tokens consumed for feed routing & spawn seeding. */
	feedJevInputTokens?: number;
	/** Arm C (`jev-feed`) fraction of evaluated per-post (post, agent) pairs filtered out below threshold (`0..1`). */
	feedFilteredRate?: number;
	/** Arm C (`jev-feed`) live 1-line nudge interrupts sent to agents. */
	feedNudgeCount?: number;
	/** Arm C (`jev-feed`) direct urgent pop-push deliveries sent to agents. */
	feedPopPushCount?: number;
	/** Arm C (`jev-feed`) free 1-line MCP piggyback hints (tracked separately from live interrupts in `ledgerPushCount`). */
	feedPiggybackHintCount?: number;
	/** Arm C (`jev-feed`) total posts popped by agents via `board_feed` or `pop_push`. */
	feedPoppedItems?: number;
}

export interface ForestMechanismTelemetry {
	maxDepth: number;
	plannerCount: number;
	workerCount: number;
	totalAgentsSpawned?: number;
	subTopologiesSpawned?: number;
	avgBranchingFactor?: number;
	plannerTokenShare: number;
	spawnBatchCalls: number;
	awaitCalls: number;
	steerOrCancelCalls: number;
	/** max(agentActiveMs) / median(agentActiveMs) across >=2 agents; 1.0 if single agent. */
	stragglerSkewRatio: number;
	/** Consecutive same-agent turns where cacheHitRate dropped by > 0.35. */
	kvCacheBustCount: number;
}

export interface GovernorMechanismTelemetry {
	scaleEvents: number;
	scaleUps: number;
	scaleDowns: number;
	minWindow?: number;
	maxWindow?: number;
	meanWindow?: number;
	minFreeMemMb?: number;
	maxCpuLoadRatio?: number;
	quotaRetries: number;
	quotaCooldowns: number;
	quotaDrainedCount: number;
	/** Shannon entropy (bits) of turn distribution across drivers. */
	providerDiversityEntropy: number;
	/** Active LLM compute share vs quota wait: llmWaitMs / max(1, llmWaitMs + quotaWaitMs). */
	activeComputeFraction: number;
}

export interface IntegrationMechanismTelemetry {
	conflictsDetected: number;
	conflictsResolved: number;
	conflictResolutionRate: number;
	semanticRegressionsDetected: number;
	semanticRepairsSucceeded: number;
	semanticRepairRate: number;
	monotonicRollbacks: number;
}

export interface SearchMechanismTelemetry {
	totalCandidates: number;
	uniqueDiffShas: number;
	/** uniqueDiffShas / max(1, totalCandidates). */
	basinDiversityRatio: number;
	/** 1 - basinDiversityRatio (fraction of redundant/duplicate candidate snapshots). */
	duplicateWorkWaste: number;
	escalations: number;
	handoffs: number;
}

export interface EvolutionMechanismTelemetry {
	familiesLaunched: number;
	familiesPruned: number;
	subDirectorsSpawned: number;
	codeCrossoversAttempted: number;
	codeCrossoversBeatParents: number;
}

export interface MetaControlTelemetry {
	decisionCalls: number;
	decisionQuestions: number;
	decisionInputTokens: number;
	meanDecisionLatencyMs: number;
	adaptiveMorphs: number;
	liveMorphs?: number;
	phaseChanges: number;
	initialTopology: string;
	finalTopology: string;
	boundEstimates: number;
	estimatedCeiling: number | null;
	hardCeiling?: number | null;
	paradigmCeiling?: number | null;
	hardBoundValid?: boolean;
	groundTruthCeiling?: number;
	/** Relative ceiling error |estimated - groundTruth| / groundTruth when both exist. */
	boundCalibrationError?: number;
	paradigmBoundCalibrationError?: number;
	boundRefinements?: number;
	paradigmShiftRounds?: number;
	advisoryCheckpoints?: number;
	checkpointsTriggered: number;
	earlyStopDecisions: number;
	fieldGuideUpdates: number;
	fieldGuideMaxBytes: number;
}

export interface MechanismTelemetry {
	board: BoardMechanismTelemetry;
	forest: ForestMechanismTelemetry;
	governor: GovernorMechanismTelemetry;
	integration: IntegrationMechanismTelemetry;
	search: SearchMechanismTelemetry;
	evolution?: EvolutionMechanismTelemetry;
	meta: MetaControlTelemetry;
}

/**
 * Exhaustive Scorecard fault state:
 * - Makes `{ hasHarnessFault: true, harnessFaults: [] }` and `{ hasHarnessFault: false, harnessFaults: [f] }` unrepresentable!
 */
export type ScorecardFaultState =
	| { readonly hasHarnessFault: false; readonly harnessFaults: readonly [] }
	| { readonly hasHarnessFault: true; readonly harnessFaults: readonly [HarnessFault, ...HarnessFault[]] };

export function toScorecardFaultState(faults: readonly HarnessFault[]): ScorecardFaultState {
	if (faults.length === 0) {
		return { hasHarnessFault: false, harnessFaults: [] };
	}
	return { hasHarnessFault: true, harnessFaults: [faults[0]!, ...faults.slice(1)] };
}

/**
 * Exhaustive Scorecard schema version discriminator:
 * - `schemaVersion: 2` GUARANTEES `anytime` and `mechanisms` are populated.
 * - `schemaVersion: 1` retains backward compatibility with historical pre-v3 runs.
 */
export type ScorecardVersioned =
	| { readonly schemaVersion: 1; readonly anytime?: AnytimeMetrics; readonly mechanisms?: MechanismTelemetry }
	| { readonly schemaVersion: 2; readonly anytime: AnytimeMetrics; readonly mechanisms: MechanismTelemetry };

export type Scorecard = {
	runId: string;
	taskId: string;
	family: TaskFamily;
	status: HarnessRunReceipt["status"];
	deliveredPass: boolean;
	deliveredScore: number;
	bestOfflinePass: boolean;
	bestOfflineScore: number;
	autoNominated: boolean;
	partialFallback?: boolean;
	nominatedSha256?: string;
	losses: LossDecomposition;
	tokens: TokenBreakdown;
	time: TimeComputeBreakdown;
	dynamics: SwarmDynamics;
	anytimeFrontier: readonly AnytimePoint[];
	reproducibility: ReproducibilityEnvelope;
	customMetrics: Record<string, number | string | boolean>;
	gradeDetails: string;
} & ScorecardFaultState & ScorecardVersioned;

export interface PromotionBar {
	minSeeds: number;
	minPassRateGain?: number;
	minScoreGain?: number;
	maxIntegrityFaults: number;
	requireCiAboveZero?: boolean;
}

export type PromotionDecision = {
	verdict: "PROMOTE" | "REJECT" | "NO_DECISION";
	reason: string;
};
