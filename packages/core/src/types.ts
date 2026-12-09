// Shared v2 vocabulary for one_piece. Zero LLM-SDK or Pi imports live in core.

export type UnionKeys<U> = U extends unknown ? keyof U : never;
export type Exclusive<U, Keys extends PropertyKey = UnionKeys<U>> =
	U extends unknown ? U & { readonly [K in Exclude<Keys, keyof U>]?: never } : never;

/** Exhaustiveness helper: fails at compile time if any discriminated union branch is unhandled. */
export function assertNever(value: never, context = "Unexpected variant"): never {
	throw new Error(`${context}: ${JSON.stringify(value)}`);
}

export type Role = "planner" | "worker" | "explorer" | "integrator" | "reviewer" | "leaf" | "root";

export type TerminalAgentStatus = "done" | "stalled" | "failed" | "stopped";
export type AgentStatus = "pending" | "running" | "parked" | TerminalAgentStatus;

export const TERMINAL_AGENT_STATUSES: readonly TerminalAgentStatus[] = ["done", "stalled", "failed", "stopped"];

export type BudgetVector = Record<string, number>;

export type EvidenceLevel =
	| "formal_proof"
	| "exact_check"
	| "empirical"
	| "conditional"
	| "hypothesis"
	| "external_acceptance";

export const EVIDENCE_LEVELS: readonly EvidenceLevel[] = [
	"formal_proof",
	"exact_check",
	"empirical",
	"conditional",
	"hypothesis",
	"external_acceptance",
];

export interface Goal {
	title: string;
	text: string;
	rubric?: string;
	targets?: string[];
	deliverable?: string;
	boundaries?: string;
}

export interface UsageRecord {
	inputTokens?: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	outputTokens?: number;
	reasoningTokens?: number;
	totalTokens?: number;
	usd?: number;
	durationMs?: number;
	/** Explicit tri-state indicators distinguishing "provider reported 0" from "omitted". */
	cacheReadReported?: boolean;
	cacheWriteReported?: boolean;
	reasoningReported?: boolean;
}

interface RunFields {
	id: string;
	topology: string;
	goal: Goal;
	budget: BudgetVector;
	spent: BudgetVector;
	workspace?: string;
	baseCommitSha?: string;
	config: Record<string, unknown>;
	createdAt: number;
	updatedAt: number;
}

export type RunPhase = Exclusive<
	| { readonly status: "running" }
	| { readonly status: "closing"; readonly statusReason?: string }
	| { readonly status: "done" | "stopped" | "failed"; readonly statusReason: string }
>;

export type RunNomination =
	| { readonly nominatedFindingId: string; readonly nominatedRevision: number }
	| { readonly nominatedFindingId?: never; readonly nominatedRevision?: never };

export type Run = RunFields & RunPhase & RunNomination;

interface AgentFields {
	id: string;
	runId: string;
	handle: string;
	role: Role;
	driverId: string;
	model?: string;
	sessionId?: string;
	parentAgentId?: string;
	/** Subtree root identifier used to scope Board v2 epistemic digests cleanly at high parallelism. */
	subtreeId?: string;
	/** Default Board v3 channel assigned to this agent (e.g. "swarm" or "team-<subtreeId>"). */
	boardChannel?: string;
	/** Recursive depth in the Planner/Worker search forest (0 = root). */
	depth?: number;
	taskId?: string;
	workspace?: string;
	branch?: string;
	turns: number;
	spent: BudgetVector;
	summary?: string;
	createdAt: number;
	updatedAt: number;
}

export type AgentPhase = Exclusive<
	| { readonly status: "pending" | "running" }
	| { readonly status: "parked" | "done" | "stopped"; readonly statusReason?: string }
	| { readonly status: "stalled" | "failed"; readonly statusReason: string }
>;

export type AgentRecord = AgentFields & AgentPhase;

export type TaskStatus = "open" | "claimed" | "done" | "blocked" | "failed" | "cancelled";

interface TaskFields {
	id: string;
	runId: string;
	title: string;
	description: string;
	role?: Role;
	dependsOn: string[];
	/** Monotonic fencing token (incremented on every lease acquisition; prevents split-brain merges). */
	fencingToken: number;
	/** Disjoint workspace file/directory prefixes owned by this ticket (prevents split-brain edits). */
	ownedPaths?: string[];
	/** Concrete acceptance criteria pinned across compaction & handoffs. */
	acceptanceCriteria?: string[];
	result?: string;
	artifactIds?: string[];
	findingId?: string;
	priority?: number;
	createdBy: string;
	createdAt: number;
	updatedAt: number;
}

export type TaskPhase = Exclusive<
	| { readonly status: "open" }
	| { readonly status: "claimed"; readonly leaseOwner: string; readonly leaseExpiresAt: number }
	| { readonly status: "done" | "blocked" | "failed" | "cancelled"; readonly completedBy?: string }
>;

export type TaskRecord = TaskFields & TaskPhase;
export type ClaimedTaskRecord = Extract<TaskRecord, { status: "claimed" }>;

export type BoardPostKind =
	| "discovery"
	| "hypothesis"
	| "blocker"
	| "counterexample"
	| "dead_end"
	| "bound_estimate"
	| "question"
	| "update";

export const BOARD_POST_KINDS: readonly BoardPostKind[] = [
	"discovery",
	"hypothesis",
	"blocker",
	"counterexample",
	"dead_end",
	"bound_estimate",
	"question",
	"update",
];

export type BoardReactionKind = "useful" | "confirm" | "dispute";

export const BOARD_REACTION_KINDS: readonly BoardReactionKind[] = ["useful", "confirm", "dispute"];

export type BoardVisibility = "subtree" | "global";

export interface BoardReference {
	postId: string;
	reason: string;
}

export interface BoardPost {
	id: string;
	runId: string;
	board?: string;
	/** Swarm Reddit channel name ("swarm" for global, "team-<slug>" for local team boards). */
	channel?: string;
	topic: string;
	/** Structured flair classification on the message board. */
	kind?: BoardPostKind;
	/** Subtree/family root identifier (enables low-noise local digests & accurate attribution). */
	subtreeId?: string;
	/** Visibility derived from channel ("swarm" -> global, "team-*" -> subtree). */
	visibility?: BoardVisibility;
	authorAgentId: string;
	authorHandle?: string;
	/** @deprecated Legacy pre-Swarm-Reddit DM recipients; kept read-only for historical DB compatibility. */
	toAgentIds?: string[];
	/** Resolved agent IDs mentioned via `@handle` / `@agentId` in this post. */
	mentions?: string[];
	/** @deprecated Legacy pre-Swarm-Reddit DM flag; new DMs live in the dedicated `dms` collection. */
	isDm?: boolean;
	/** Optional explicit or extracted 1-line title/headline (distinct from `body`). */
	summary?: string;
	body: string;
	references?: BoardReference[];
	artifactIds?: string[];
	parentPostId?: string;
	/** Direct reply target post ID. */
	replyToId?: string;
	/** Quoted / crossposted source post ID. */
	quotedPostId?: string;
	threadId?: string;
	labels?: Record<string, string>;
	/** Lightweight peer reactions keyed by reaction kind -> distinct peer agent IDs (no self-votes). */
	reactions?: Partial<Record<BoardReactionKind, string[]>>;
	supersedes?: string;
	supersededBy?: string;
	editedAt?: number;
	outdated?: boolean;
	outdatedReason?: string;
	seq?: number;
	idempotencyKey?: string;
	createdAt: number;
}

/** Private agent-to-agent direct message stored in the dedicated `dms` collection (away from the message board). */
export interface DirectMessage {
	id: string;
	runId: string;
	/** Canonical sorted participant key (e.g. "agt-a::agt-b") grouping private conversations. */
	conversationKey: string;
	threadId?: string;
	replyToId?: string;
	fromAgentId: string;
	fromHandle?: string;
	toAgentIds: string[];
	toHandles?: string[];
	body: string;
	/** Optional public BoardPost ID referenced privately without commenting on the public board. */
	aboutPostId?: string;
	artifactIds?: string[];
	/** Distinct agent IDs that have read this DM. */
	readBy?: string[];
	seq: number;
	idempotencyKey?: string;
	createdAt: number;
}

export type SteerType = "human" | "parent" | "director" | "insight_fanout";

export type BoardPushMode = "off" | "push-ledger" | "jev-feed";

export type FeedInterruptDelivery = "hybrid" | "nudge_only" | "pop_push";

export interface BoardPushPolicy {
	readonly mode: BoardPushMode;
	/** Wall-clock interval between ledger push checks per active agent (default 120_000 ms). */
	readonly intervalMs?: number;
	/** Consecutive non-board local tool calls before triggering a ledger push if unread items exist (default 20). */
	readonly localToolStreakThreshold?: number;
	/** Minimum cooldown between two live pushes to the same agent (default 45_000 ms for push-ledger, 60_000 ms for jev-feed). */
	readonly minGapMs?: number;
	/** Hard cap on live pushes per outer handle.runTurn() call (default 12 for push-ledger, 8 for jev-feed). */
	readonly maxPushesPerTurn?: number;
	/** Maximum unread posts included in a single ledger push or feed pop (default 8). */
	readonly maxItemsPerPush?: number;
	/** Hard UTF-8 byte cap per pushed ledger/feed block (default 2_400 bytes / ~600 tokens). */
	readonly maxBytesPerPush?: number;
	/** Allow safe post-tool_result checkpoint-and-resume on resumable ACP drivers (default true). */
	readonly allowCheckpointResume?: boolean;
	/** Arm C (`jev-feed`) interrupt delivery strategy (default "hybrid": nudge on batch size, pop-push on urgent/@mention). */
	readonly feedInterruptDelivery?: FeedInterruptDelivery;
	/** Arm C (`jev-feed`) optional fixed batch size override (omit for adaptive volume-scaled threshold: 1 when quiet -> up to 8 when busy). */
	readonly feedBatchSize?: number;
	/** Arm C (`jev-feed`) minimum local tool calls since turn start / last board touch before sending a non-urgent batch nudge (default 5). */
	readonly feedMinToolsBeforeNudge?: number;
	/** Arm C (`jev-feed`) Jev expected rubric score [0..2] required to enqueue a post into an agent's feed (default 0.65). */
	readonly feedQueueThreshold?: number;
	/** Arm C (`jev-feed`) Jev expected rubric score [0..2] required to classify a post as urgent (default 1.55). */
	readonly feedUrgentThreshold?: number;
	/** Arm C (`jev-feed`) maximum buffered unread items per agent feed queue (default 32). */
	readonly feedMaxQueuePerAgent?: number;
	/** Arm C (`jev-feed`) seed a newly spawned agent's feed with 1 Jev pass over recent unseen global posts (default true). */
	readonly feedSeedOnSpawn?: boolean;
	/** Arm C (`jev-feed`) max candidate agents scored per single Jev decide() call (default 20). */
	readonly feedJevChunkSize?: number;
	/** Arm C (`jev-feed`) max concurrent in-flight Jev decide() calls across bursty posts (default 4). */
	readonly feedMaxConcurrentJevCalls?: number;
	/** Arm C (`jev-feed`) max candidate agents sent to Jev per post via heuristic pre-filter shortlist (default 20). */
	readonly feedMaxJevCandidatesPerPost?: number;
	/** Arm C (`jev-feed`) max queued Jev calls waiting for a semaphore slot before instant heuristic fallback (default 16). */
	readonly feedMaxPendingJevCalls?: number;
	/** Arm C (`jev-feed`) max ms a routing call may wait in the Jev semaphore queue before heuristic fallback (default 15_000). */
	readonly feedMaxQueueWaitMs?: number;
}

export type IncomingAgentEnvelope = Exclusive<
	| { readonly kind: "dm"; readonly dm: DirectMessage }
	| { readonly kind: "mention"; readonly post: BoardPost }
	| {
		readonly kind: "steer";
		readonly steerId: string;
		readonly fromAgentId: string;
		readonly fromHandle?: string;
		readonly steerType: SteerType;
		readonly sourcePostId?: string;
		readonly body: string;
		readonly createdAt: number;
	}
>;

export interface SwarmUserEntry {
	readonly agentId: string;
	readonly handle: string;
	readonly role: Role;
	readonly status: AgentStatus;
	readonly subtreeId: string;
	readonly familyName?: string;
	readonly channel?: string;
	readonly parentAgentId?: string;
	readonly parentHandle?: string;
	readonly findingCount: number;
	readonly acceptedFindings: number;
	readonly bestScore?: number;
	readonly postCount: number;
	readonly reachableForDm: boolean;
	readonly isSelf?: boolean;
	readonly isParent?: boolean;
}

export interface SwarmUserProfile extends SwarmUserEntry {
	readonly hypothesis?: string;
	readonly nicheTag?: string;
	readonly childHandles: readonly string[];
	readonly recentFindings: ReadonlyArray<{
		readonly id: string;
		readonly status: string;
		readonly score?: number;
		readonly claim: string;
	}>;
	readonly recentPosts: ReadonlyArray<{
		readonly id: string;
		readonly channel: string;
		readonly kind?: BoardPostKind;
		readonly topic: string;
		readonly headline: string;
	}>;
}

export interface DmConversationSummary {
	readonly conversationKey: string;
	readonly participantIds: readonly string[];
	readonly participantHandles: readonly string[];
	readonly messageCount: number;
	readonly unreadCount: number;
	readonly latest: DirectMessage;
}

// --- Evolution v4 (Director-Led Asynchronous Recursive GA) Types ---

export type EvolutionFamilyPhase = Exclusive<
	| { readonly status: "active"; readonly activeAgentIds: readonly string[] }
	| { readonly status: "converged"; readonly bestFindingId: string; readonly reason: string }
	| { readonly status: "merged"; readonly mergedIntoFamilyId: string; readonly crossoverFindingId: string }
	| { readonly status: "pruned"; readonly reason: string }
>;

export interface EvolutionFamilyFields {
	readonly id: string;
	readonly parentFamilyId?: string;
	readonly directorAgentId: string;
	readonly name: string;
	readonly hypothesis: string;
	readonly nicheTag: string;
	readonly channel: string;
	readonly depth: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export type EvolutionFamilyRecord = EvolutionFamilyFields & EvolutionFamilyPhase;

export type EvolutionOperator = "seed" | "mutate" | "crossover" | "subtopology";

export interface EvolutionEliteRecord {
	readonly findingId: string;
	readonly revision: number;
	readonly familyId: string;
	readonly branch: string;
	readonly commitSha: string;
	readonly treeSha: string;
	readonly score: number;
	readonly accepted: boolean;
	readonly operator: EvolutionOperator;
	readonly parentFindingIds: readonly string[];
	readonly nicheSignature: string;
	readonly diffStat: string;
	readonly summary: string;
	readonly createdAt: number;
	/** True when the worker explicitly called `report_finding`; false for passive exit auto-snapshots. */
	readonly explicitlyReported?: boolean;
	/** Verification level declared by the finding (`exact_check` > `empirical` > `conditional` > `hypothesis`). */
	readonly verificationLevel?: EvidenceLevel;
	/** True when explicitly crowned by the Evolution Director (`evo_nominate`) or tie-break adjudicator. */
	readonly directorPreferred?: boolean;
}

// --- Roofline Bounds & External Research/Eval Control Plane Types ---

export type ExecutionControlMode = "eval" | "research";

export type RunControlStatus = "running" | "paused" | "coalescing";

export interface BreakableAssumption {
	readonly id: string;
	readonly assumption: string;
	readonly unlockHint: string;
	readonly tier: "paradigm" | "hard";
	readonly status: "active" | "attempted" | "broken" | "confirmed_hard";
}

export interface RooflineBoundSnapshot {
	readonly metricName: string;
	readonly higherIsBetter: boolean;
	/** Tier 1: Physical / mathematical speed-of-light limit (hard roof). */
	readonly hardCeiling: number | null;
	/** True only if hardCeiling is an exact mathematical/spec limit (e.g. score=1.0 or proven exact floor). */
	readonly isProvenHard: boolean;
	/** Tier 2: Bottleneck-constrained ceiling under the current algorithmic paradigm. */
	readonly paradigmCeiling: number | null;
	/** Backwards-compatible scalar alias: paradigmCeiling ?? hardCeiling. */
	readonly estimatedCeiling: number | null;
	readonly activeBottleneck: string;
	readonly derivationSummary: string;
	readonly keyAssumptions: string[];
	readonly breakableAssumptions: readonly BreakableAssumption[];
	/** Fraction of Tier-2 paradigmCeiling that triggers a paradigm-shift directive (default 0.90). */
	readonly paradigmShiftFraction: number;
	/** Fraction of Tier-1 hardCeiling that triggers completion/checkpoint (default 0.96). */
	readonly stoppingFraction: number;
	readonly confidence: number;
	readonly revision: number;
	readonly boardPostId?: string;
}

export interface BoundOverride {
	readonly hardCeiling?: number | null;
	readonly paradigmCeiling?: number | null;
	readonly activeBottleneck?: string;
	readonly markAssumptionBroken?: string;
}

export type RunControlPayload = Exclusive<
	| { readonly type: "pause"; readonly reason?: string }
	| { readonly type: "resume"; readonly steeringNote?: string }
	| { readonly type: "steer"; readonly message: string; readonly targetAgentId?: string; readonly scope?: "next_wave" | "live_workers" | "both" }
	| { readonly type: "update_bound"; readonly override: BoundOverride; readonly reason?: string }
	| { readonly type: "coalesce"; readonly reason?: string }
>;

export interface RunControlCommandRecord {
	readonly id: string;
	readonly runId: string;
	readonly issuedBy: "cli" | "dashboard" | "callback" | "os";
	readonly createdAt: number;
	readonly acknowledgedAt?: number;
	readonly rejectedReason?: string;
	readonly payload: RunControlPayload;
}

export interface ArtifactRecord {
	id: string;
	runId: string;
	sha256: string;
	label: string;
	mimeType: string;
	bytes: number;
	path: string;
	createdBy?: string;
	createdAt: number;
}

export type VerificationReceipt = {
	checker: string;
	version: string;
	kind: "suite" | "counterexample";
	durationMs?: number;
	message: string;
	score?: number;
} & Exclusive<
	| { readonly status: "passed" }
	| { readonly status: "failed"; readonly counterexample?: string }
	| { readonly status: "error" | "invalid" }
>;

export type SnapshotState =
	| { readonly artifactSha256: string; readonly snapshotDir: string; readonly snapshotNote?: never }
	| { readonly artifactSha256?: never; readonly snapshotDir?: never; readonly snapshotNote: string };

export type FindingSubmission = {
	revision: number;
	claim: string;
	summary: string;
	evidence: string[];
	level: EvidenceLevel;
	scope?: string;
	verifier?: { name: string; version: string };
	/** Content-addressed git tree hash (`HEAD^{tree}`) for basin deduplication. */
	treeSha?: string;
	score?: number;
	checks: VerificationReceipt[];
	at: number;
} & SnapshotState;

export type ReviewLens = "executable" | "blind-diff" | "transcript-audit";

export interface ReviewRound {
	round: number;
	revision: number;
	reviewerAgentId: string;
	reviewerDriverId?: string;
	lens?: ReviewLens;
	verdict: "accepted" | "rejected" | "needs_work";
	message: string;
	confidence?: number;
	/** Distinguishes clean structured JSON verdicts from fail-closed heuristic fallbacks. */
	parseStatus?: "parsed" | "fallback_failed_closed";
	checksRun: string[];
	at: number;
}

export type FindingStatus = "pending_review" | "accepted" | "rejected" | "needs_work" | "unreviewed";

interface FindingFields {
	id: string;
	runId: string;
	authorAgentId: string;
	authorDriverId?: string;
	taskId?: string;
	claim: string;
	summary: string;
	evidence: string[];
	level: EvidenceLevel;
	score?: number;
	submissions: FindingSubmission[];
	rounds: ReviewRound[];
	buildsOn: string[];
	createdAt: number;
	updatedAt: number;
}

export type FindingPhase = Exclusive<
	| { readonly status: "pending_review" }
	| { readonly status: "accepted" | "rejected" | "needs_work"; readonly confidence?: number }
	| { readonly status: "unreviewed"; readonly reviewError: string; readonly retryAfter?: number }
>;

export type Finding = FindingFields & FindingPhase;

export type Report = {
	id: string;
	runId: string;
	kind: "final" | "interim" | "handoff";
	title: string;
	markdown: string;
	createdAt: number;
} & RunNomination;

interface ProviderQuotaFields {
	id: string;
	runId?: string;
	driverId: string;
	consecutiveErrors: number;
	updatedAt: number;
}

export type ProviderQuotaPhase = Exclusive<
	| { readonly state: "healthy" }
	| { readonly state: "cooldown"; readonly cooldownUntil: number; readonly reason: string }
	| { readonly state: "drained"; readonly reason: string }
>;

export type ProviderQuotaRecord = ProviderQuotaFields & ProviderQuotaPhase;

// --- Scheduler Job Types (preserved for compatibility with packages/scheduler) ---

export type JobStatus = JobPhase["status"];

interface JobSpecFields {
	pool: string;
	command: string;
	label?: string;
	cwd?: string;
	inputs?: string[];
	units?: number;
	exclusive?: boolean;
	timeoutSeconds?: number;
	capabilities?: string[];
	gate?: string;
	compilerSmoke?: boolean;
	cache?: boolean;
	idempotencyKey?: string;
}

export type JobSpec = JobSpecFields & (
	| { readonly requireOutputs: true; readonly outputFiles: [string, ...string[]] }
	| { readonly requireOutputs?: false; readonly outputFiles?: string[] }
);

export interface HostProcessSnapshot {
	sampledAt: number;
	readable: boolean;
	processCount: number;
	executableNames: string[];
	matches: Array<{ pid: number; executable: string }>;
}

export type JobOutputFile = { path: string } & (
	| { readonly bytes: number; readonly sha256: string; readonly status?: never }
	| { readonly status: "missing" | "unavailable" | "too_large" | "changed" | "stale"; readonly bytes?: never; readonly sha256?: never }
);

interface JobFields {
	id: string;
	runId: string;
	nodeId: string;
	taskId?: string;
	resumesJobId?: string;
	workingDirectory?: string;
	spec: JobSpec;
	cacheKey: string;
	stdout?: string;
	stderr?: string;
	unitsUsed?: number;
	queuedAt: number;
	receipt?: {
		inputHashes: Record<string, string>;
		inputHashAlgorithm?: "sha256" | "sha256-base64";
		host: string;
		durationMs: number;
		toolchain?: Record<string, string>;
		hostProcessSnapshot?: HostProcessSnapshot;
		outputFiles?: JobOutputFile[];
	};
}

type FailureTiming =
	| { readonly failureStage: "admission" | "gate"; readonly startedAt?: never }
	| { readonly failureStage: "execution"; readonly startedAt: number }
	| { readonly failureStage?: "interrupted"; readonly startedAt?: number };

export type JobPhase = Exclusive<
	| { readonly status: "queued" }
	| { readonly status: "gated" }
	| { readonly status: "leasing" }
	| { readonly status: "running"; readonly startedAt: number }
	| { readonly status: "succeeded" | "cached"; readonly startedAt: number; readonly finishedAt: number; readonly exitCode: 0 }
	| ({ readonly status: "failed"; readonly finishedAt: number; readonly exitCode?: number; readonly failureDetail?: string } & FailureTiming)
	| ({ readonly status: "cancelled"; readonly finishedAt: number } & (
		| ({ readonly withdrawal?: never; readonly exitCode?: number; readonly failureDetail?: string } & FailureTiming)
		| { readonly withdrawal: { reason: string; reusedJobId?: string }; readonly startedAt?: never;
			readonly exitCode?: never; readonly failureStage?: never; readonly failureDetail?: never }
	))
>;

export type Job = JobFields & (
	| (Extract<JobPhase, { status: "gated" }> & { spec: JobSpec & ({ gate: string } | { compilerSmoke: true }) })
	| Exclude<JobPhase, { status: "gated" }>
);

export type FinishedJob = Extract<Job, { finishedAt: number }>;

export function isFinishedJob(job: Job): job is FinishedJob {
	return job.finishedAt !== undefined;
}

// --- Runtime-Agnostic Tool Definitions (JSON Schema, zero Pi coupling) ---

export interface JsonSchema {
	type?: string | string[];
	description?: string;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	items?: JsonSchema;
	enum?: unknown[];
	additionalProperties?: boolean | JsonSchema;
	default?: unknown;
	minimum?: number;
	maximum?: number;
	[key: string]: unknown;
}

export interface ToolContext {
	readonly runId: string;
	readonly agentId: string;
	readonly role: Role;
	readonly workspace?: string;
	readonly signal: AbortSignal;
}

export interface ToolResult {
	text: string;
	isError?: boolean;
	data?: Record<string, unknown>;
}

export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: JsonSchema;
	execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}
