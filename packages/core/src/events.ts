import { Mailbox } from "./mailbox.ts";
import type { Redactor } from "./redact.ts";
import type { Collection, Documents, HarnessEvent, Store } from "./store.ts";
import type {
	AgentStatus,
	BoardPostKind,
	BoardReactionKind,
	EvidenceLevel,
	ExecutionControlMode,
	FinishedJob,
	Job,
	ReviewRound,
	Run,
	RunControlPayload,
	RunControlStatus,
	SteerType,
	TaskStatus,
} from "./types.ts";

type RunEnded = {
	status: Exclude<Run["status"], "running">;
	reason: string;
	activeMs?: number;
	workerComputeMs?: number;
	waitedMs?: number;
	providerWaitedMs?: number;
	parkedWaitedMs?: number;
};

export interface LifecycleEvents {
	"run.started": { topology: string; goal: string };
	"run.closing": { reason: string; reservePct?: number };
	"run.finishing": RunEnded;
	"run.finished": RunEnded;
	"run.nominated": { findingId: string; revision: number; auto: boolean; artifactSha256?: string; partialFallback?: boolean };
	"run.control_applied": { commandId: string; type: RunControlPayload["type"]; issuedBy: string; nextState: RunControlStatus; detail?: string };
	"run.paused": { reason: string };
	"run.resumed": { pausedMs: number; steeringNote?: string };
	"agent.spawned": { agentId: string; role: string; driverId: string; model?: string; taskId?: string; workspace?: string; waitedMs?: number };
	"agent.status": { status: AgentStatus; reason?: string };
	"agent.turn": {
		turn: number;
		driverId: string;
		model?: string;
		status?: string;
		toolSig?: string;
		diffSha?: string;
		durationMs?: number;
		execMs?: number;
		waitedMs?: number;
		providerWaitMs?: number;
		parkedWaitMs?: number;
		firstActivityMs?: number;
		inputTokens?: number;
		outputTokens?: number;
		cachedTokens?: number;
		cacheWriteTokens?: number;
		cacheHitRate?: number;
		reasoningTokens?: number;
		totalTokens?: number;
		usd?: number;
		error?: string;
		quotaErrorKind?: string;
		promptBytes?: number;
		finalTextBytes?: number;
		transcriptFile?: string;
		/** True when this turn yielded strictly for an Arm B Push-Ledger ACP checkpoint-resume continuation. */
		ledgerYield?: boolean;
	};
	"agent.stalled": { agentId: string; reason: string; repeatCount?: number };
	"agent.escalated": { agentId: string; fromDriver: string; toDriver: string; fromTier: string; toTier: string; reason: string };
	"agent.compacted": { agentId: string; strategy: "micro" | "anchor"; beforeTokens: number; afterTokens: number; prunedCount: number; compactionCount: number };
	"agent.handoff": { agentId: string; fromDriver: string; toDriver: string; workspace: string; handoffPath: string; reasonKind?: string; waitedMs?: number };
	"refinery.conflict_resolved": { taskId: string; branch: string; conflictFiles: string[]; commitSha: string };
	"refinery.semantic_regression": { taskId: string; branch: string; reason: string; repaired: boolean; rolledBack: boolean };
	"peer.conflict_detected": { peerHandle: string; branch: string; conflictFiles: string[] };
	"peer.conflict_resolved": { peerHandle: string; branch: string; conflictFiles: string[]; commitSha: string };
	"peer.trunk_repaired": { reason: string; repaired: boolean; commitSha?: string };
	"field_guide.updated": { lines: number; bytes: number; mode: "deterministic" | "llm"; path: string; wave: number };
	"skill.loaded": { skill: string; source: string; bytes: number };
	"codemode.executed": { exitCode: number; durationMs: number; outputBytes: number; artifactId?: string };
	"driver.tool_call": { tool: string; callId?: string; argsPreview?: string; isMcp?: boolean; driverId?: string };
	"driver.tool_result": { tool: string; callId?: string; isError: boolean; outputPreview?: string; durationMs?: number; isMcp?: boolean; driverId?: string };
	"driver.error": { message: string; driverId?: string };
	"task.created": { taskId: string; title: string; dependsOn: string[] };
	"task.ready": { taskId: string; title: string; reason?: string; avoidedDriver?: string };
	"task.claimed": { taskId: string; agentId: string; fencingToken: number; leaseExpiresAt: number };
	"task.status": { taskId: string; status: TaskStatus; result?: string };
	"board.posted": {
		postId: string;
		topic: string;
		channel?: string;
		kind?: BoardPostKind;
		authorAgentId: string;
		authorHandle?: string;
		toAgentIds?: string[];
		mentions?: string[];
		isDm?: boolean;
		threadId?: string;
		replyToId?: string;
		quotedPostId?: string;
		supersedes?: string;
		labels?: Record<string, string>;
	};
	"board.delivered": {
		postId: string;
		recipientAgentId: string;
		via:
			| "mcp_piggyback"
			| "await_wakeup"
			| "native_steer"
			| "push_ledger_piggyback"
			| "push_ledger_steer"
			| "push_ledger_hook"
			| "push_ledger_resume"
			| "push_feed_nudge"
			| "push_feed_push"
			| "push_feed_piggyback"
			| "board_feed";
	};
	"board.ledger_pushed": {
		recipientAgentId: string;
		via: "mcp_piggyback" | "native_steer" | "claude_hook" | "checkpoint_resume";
		trigger: "interval" | "tool_streak" | "mcp_piggyback" | "mention_urgent";
		postIds: string[];
		fromCursor: number;
		toCursor: number;
		bytes: number;
		localToolStreak: number;
		droppedOverflowCount?: number;
	};
	"board.feed_routed": {
		postId: string;
		scorer: "jev" | "mixed" | "heuristic_fallback" | "direct_bypass";
		jevRequests: number;
		isSpawnSeed?: boolean;
		evaluatedAgents: number;
		enqueuedCount: number;
		urgentCount: number;
		filteredCount: number;
		latencyMs: number;
		queueWaitMs?: number;
		inputTokens: number;
	};
	"board.feed_notified": {
		recipientAgentId: string;
		via: "mcp_piggyback" | "native_steer" | "claude_hook" | "checkpoint_resume";
		deliveryKind: "nudge" | "pop_push" | "piggyback_hint";
		trigger: "urgent_drop" | "batch_size" | "mcp_piggyback" | "mention_urgent";
		postIds: string[];
		queueRemaining: number;
		bytes: number;
		localToolStreak: number;
	};
	"board.feed_popped": {
		agentId: string;
		postIds: string[];
		remainingCount: number;
		via: "board_feed" | "pop_push";
	};
	"board.edited": { postId: string; authorAgentId: string; outdated?: boolean; outdatedReason?: string };
	"board.outdated": { postId: string; actorAgentId: string; reason: string };
	"board.labeled": { postId: string; set?: Record<string, string>; unset?: string[]; actorId: string };
	"board.reacted": { postId: string; actorAgentId: string; reaction: BoardReactionKind; removed?: boolean };
	"dm.sent": {
		dmId: string;
		conversationKey: string;
		fromAgentId: string;
		fromHandle?: string;
		toAgentIds: string[];
		toHandles?: string[];
		replyToId?: string;
		threadId?: string;
		aboutPostId?: string;
	};
	"dm.delivered": {
		dmId: string;
		recipientAgentId: string;
		via: "mcp_piggyback" | "await_wakeup" | "native_steer" | "dm_inbox";
	};
	"dm.read": { dmIds: string[]; readerAgentId: string };
	"agent.steered": {
		steerId: string;
		fromAgentId: string;
		fromHandle?: string;
		targetAgentId: string;
		targetHandle?: string;
		steerType: SteerType;
		sourcePostId?: string;
		body: string;
		via: "native_steer" | "mcp_piggyback" | "await_wakeup";
	};
	"artifact.stored": { artifactId: string; sha256: string; bytes: number; label: string };
	"job.started": { jobId: string; pool: string; exclusive: boolean };
	"job.leasing": { jobId: string; pool: string };
	"job.rejected": { operation: "submit_job" | "resume_job"; pool?: string; label?: string; taskId?: string; reason: string };
	"job.finished": { jobId: string; status: FinishedJob["status"]; exitCode?: number; units?: number };
	"job.interrupted": { jobId: string; previousStatus: Exclude<Job, FinishedJob>["status"] };
	"finding.reported": { findingId: string; revision: number; claim: string; level: EvidenceLevel; artifactSha256?: string };
	"finding.verification": { findingId: string; revision: number; scope: string; status: string; message: string; score?: number };
	"finding.verdict": { findingId: string; revision: number; verdict: ReviewRound["verdict"]; confidence?: number };
	"quota.retry": { driverId: string; attempt: number; waitMs: number; reason: string };
	"quota.cooldown": { driverId: string; until: number; reason: string };
	"quota.drained": { driverId: string; reason: string };
	"governor.scaled": { driverId: string; prevWindow: number; nextWindow: number; reason: string; freeMemMb: number; cpuLoadRatio: number };
	"decision.evaluated": {
		purpose: string;
		provider: string;
		model: string;
		questionCount: number;
		inputTokens: number;
		latencyMs: number;
		choice?: string;
		confidence?: number;
		probabilities?: Record<string, number>;
	};
	"board.promoted": {
		postId: string;
		novelty?: number;
		broadcastProb?: number;
		crossoverProb?: number;
		actorRole?: "planner" | "director" | "os";
		sourceChannel?: string;
		targetChannel?: string;
		quotedPostId?: string;
		reason: string;
	};
	"bound.estimated": {
		metricName: string;
		estimatedCeiling: number | null;
		hardCeiling?: number | null;
		paradigmCeiling?: number | null;
		isProvenHard?: boolean;
		activeBottleneck?: string;
		isRefinement?: boolean;
		stoppingFraction: number;
		confidence: number;
		assumptions: string[];
	};
	"bound.paradigm_shift": {
		generation: number;
		bestScore: number;
		paradigmCeiling: number;
		hardCeiling: number | null;
		targetAssumption: string;
		unlockHint: string;
	};
	"adaptive.morphed": { from: string; to: string; reason: string; confidence?: number; live?: boolean };
	"researcher.checkpoint": {
		policy: "coalesce" | "interactive" | "pause" | "notify";
		trigger: string;
		bestScore?: number;
		estimatedCeiling?: number | null;
		hardCeiling?: number | null;
		paradigmCeiling?: number | null;
		briefPath?: string;
		controlMode?: ExecutionControlMode;
		action: string;
	};
	"evolution.family_launched": {
		familyId: string;
		parentFamilyId?: string;
		directorAgentId: string;
		name: string;
		channel?: string;
		hypothesis: string;
		nicheTag: string;
		depth: number;
	};
	"evolution.family_pruned": { familyId: string; reason: string; bestScore?: number };
	"evolution.crossover_started": {
		crossoverId: string;
		parentA: string;
		parentB: string;
		branchA: string;
		branchB: string;
		mode: "direct" | "subtree";
	};
	"evolution.crossover_completed": {
		crossoverId: string;
		parentA: string;
		parentB: string;
		beatBothParents: boolean;
		childScore?: number;
		parentMaxScore?: number;
		findingId?: string;
	};
	"topology.spawned": {
		parentAgentId: string;
		topology: string;
		subtreeId: string;
		depth: number;
		baseRef?: string;
		goalPreview: string;
	};
	"topology.completed": {
		parentAgentId: string;
		topology: string;
		subtreeId: string;
		status: string;
		bestScore?: number;
		branch?: string;
		nominatedFindingId?: string;
		nominatedRevision?: number;
	};
	"phase.changed": { from?: string; to: string; reason: string };
	"budget.charged": {
		agentId?: string;
		driverId?: string;
		model?: string;
		tokens?: number;
		inputTokens?: number;
		outputTokens?: number;
		cachedTokens?: number;
		cacheWriteTokens?: number;
		reasoningTokens?: number;
		cacheReadReported?: boolean;
		cacheWriteReported?: boolean;
		reasoningReported?: boolean;
		usd?: number;
		units?: Record<string, number>;
	};
}

type EmitArgs<K extends string> = K extends keyof LifecycleEvents
	? [data: LifecycleEvents[K], nodeId?: string, meta?: EmitMeta]
	: [data?: Record<string, unknown>, nodeId?: string, meta?: EmitMeta];

export interface EmitMeta {
	causalParents?: string[];
	idempotencyKey?: string;
}

export type EventListener = (event: HarnessEvent) => void;

/**
 * The append-only event spine. Every state change is redacted, persisted to the store,
 * and delivered in FIFO sequence to reactive triggers, topology plugins, and telemetry.
 */
export class EventBus {
	private readonly listeners = new Set<EventListener>();
	private readonly delivery: Mailbox<HarnessEvent>;

	readonly store: Store;
	readonly redactor: Redactor;

	constructor(store: Store, redactor: Redactor) {
		this.store = store;
		this.redactor = redactor;
		this.delivery = new Mailbox<HarnessEvent>((event) => {
			for (const listener of [...this.listeners]) {
				try {
					listener(structuredClone(event));
				} catch {
					// A broken listener never breaks the swarm OS.
				}
			}
		});
	}

	emit<K extends string>(runId: string, type: K, ...args: EmitArgs<NoInfer<K>>): HarnessEvent;
	emit(runId: string, type: string, data: Record<string, unknown> = {}, nodeId?: string, meta?: EmitMeta): HarnessEvent {
		const clean = this.redactor.redact(data);
		const event: Omit<HarnessEvent, "seq"> = {
			ts: Date.now(),
			runId,
			type,
			nodeId,
			causalParents: meta?.causalParents,
			idempotencyKey: meta?.idempotencyKey,
			data: clean,
		};
		const seq = this.store.appendEvent(event);
		const full: HarnessEvent = { ...event, seq };
		this.delivery.send(structuredClone(full));
		return full;
	}

	/** Persist a document and announce the change. */
	save<K extends Collection>(collection: K, doc: Documents[NoInfer<K>], nodeId?: string): void {
		const clean = this.redactor.redact(doc);
		this.store.put(collection, clean);
		const runId = "runId" in doc && typeof doc.runId === "string" ? doc.runId : doc.id;
		this.emit<`${Collection}.updated`>(runId, `${collection}.updated`, { id: doc.id }, nodeId);
	}

	/** Persist a document explicitly scoped to a runId and emit its update event. */
	saveForRun<K extends Collection>(runId: string, collection: K, doc: Documents[NoInfer<K>], nodeId?: string): void {
		const clean = this.redactor.redact(doc);
		this.store.put(collection, clean);
		this.emit<`${Collection}.updated`>(runId, `${collection}.updated`, { id: doc.id }, nodeId);
	}

	on(listener: EventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
}
