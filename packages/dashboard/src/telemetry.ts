import type { AgentRecord, BoardPost, DirectMessage, Finding, HarnessEvent, Job, ProviderQuotaRecord, Run, Store } from "@one-piece/core";

export type SpendGroup = "core_worker" | "orchestration" | "extracurricular";
export type SpendSubcategory =
	| "worker"
	| "planner"
	| "bound_analyst"
	| "dreamer"
	| "reviewer"
	| "integrator"
	| "sidekick"
	| "wrapup";

export interface ProviderTelemetryRow {
	driverId: string;
	models: string[];
	agents: number;
	turns: number;
	tokens: number;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	usd: number;
	execMs: number;
	providerWaitMs: number;
	errors: number;
	retries: number;
	cooldowns: number;
	drained: number;
	quotaState: ProviderQuotaRecord["state"] | "unknown";
	cooldownUntil?: number;
	quotaReason?: string;
}

export interface RoleTelemetryRow {
	role: string;
	agents: number;
	running: number;
	turns: number;
	tokens: number;
	usd: number;
	execMs: number;
}

export interface AgentTelemetrySummary {
	agentId: string;
	spendGroup: SpendGroup;
	spendSubcategory: SpendSubcategory;
	turns: number;
	tokens: number;
	inputTokens: number;
	outputTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	reasoningTokens: number;
	cacheHitRate: number | null;
	usd: number;
	execMs: number;
	providerWaitMs: number;
	parkedWaitMs: number;
	toolCalls: number;
	mcpCalls: number;
	toolErrors: number;
	lastTool?: string;
	lastToolArgs?: string;
	lastToolAt?: number;
	lastEventType?: string;
	lastEventSummary?: string;
	lastActivityAt?: number;
	lastTurnStatus?: string;
	lastDiffSha?: string;
	handoffs: number;
	compactions: number;
	stalls: number;
	escalations: number;
}

export interface FamilyTelemetryRow {
	id: string;
	parentFamilyId?: string;
	directorAgentId?: string;
	name: string;
	hypothesis?: string;
	nicheTag?: string;
	channel: string;
	depth: number;
	status: "active" | "pruned" | "done";
	pruneReason?: string;
	bestScore: number | null;
	agentIds: string[];
	runningAgents: number;
	doneAgents: number;
	parkedAgents: number;
	failedAgents: number;
	turns: number;
	tokens: number;
	inputTokens: number;
	cachedTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	usd: number;
	execMs: number;
	postCount: number;
	findingCount: number;
	acceptedFindings: number;
	launchedAt?: number;
	lastActivityAt?: number;
	latestSummary?: string;
	activeWorkPreview?: string;
}

export interface JevDecisionCall {
	seq: number;
	ts: number;
	purpose: string;
	provider: string;
	model: string;
	questionCount: number;
	inputTokens: number;
	outputTokens: number;
	usd: number;
	latencyMs: number;
	choice?: string;
	confidence?: number;
	probabilities?: Record<string, number>;
	nodeId?: string;
}

export interface JevPurposeRow {
	purpose: string;
	calls: number;
	questions: number;
	inputTokens: number;
	usd: number;
	totalLatencyMs: number;
	avgLatencyMs: number;
}

export interface JevTelemetry {
	calls: number;
	questions: number;
	inputTokens: number;
	outputTokens: number;
	usd: number;
	totalLatencyMs: number;
	avgLatencyMs: number;
	providers: string[];
	models: string[];
	byPurpose: JevPurposeRow[];
	recentCalls: JevDecisionCall[];
}

export interface SpendBucketRow {
	id: string;
	label: string;
	agents: number;
	callsOrTurns: number;
	tokens: number;
	inputTokens: number;
	cachedTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	usd: number;
	execMs: number;
	shareOfTotalTokens: number;
}

export interface ExtracurricularRow {
	id: SpendSubcategory;
	label: string;
	description: string;
	agents: number;
	running: number;
	turns: number;
	tokens: number;
	inputTokens: number;
	cachedTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	usd: number;
	execMs: number;
	agentIds: string[];
}

export interface SpendBreakdown {
	grandTotalTokens: number;
	grandTotalUsd: number;
	agentTokens: number;
	agentUsd: number;
	jevTokens: number;
	jevUsd: number;
	extracurricularTokens: number;
	extracurricularUsd: number;
	buckets: SpendBucketRow[];
	extracurricularByCategory: ExtracurricularRow[];
	computeUnits: Record<string, number>;
}

export interface CrossoverEdge {
	crossoverId: string;
	parentA: string;
	parentB: string;
	branchA: string;
	branchB: string;
	mode: string;
	completed: boolean;
	beatBothParents?: boolean;
	childScore?: number;
	parentMaxScore?: number;
	findingId?: string;
	ts: number;
}

export interface SubtopologySpan {
	parentAgentId: string;
	topology: string;
	subtreeId: string;
	depth: number;
	goalPreview: string;
	status: string;
	bestScore?: number;
	branch?: string;
	startedAt: number;
	completedAt?: number;
}

export interface SpendPoint {
	seq: number;
	ts: number;
	cumTokens: number;
	cumInputTokens: number;
	cumCachedTokens: number;
	cumOutputTokens: number;
	cumReasoningTokens: number;
	cumUsd: number;
	deltaTokens: number;
	deltaUsd: number;
	activeAgents: number;
	agentId?: string;
	driverId?: string;
	familyId?: string;
}

export interface QuotaGovernorEvent {
	seq: number;
	ts: number;
	type: string;
	driverId?: string;
	detail: string;
	data: Record<string, unknown>;
}

export interface MilestoneEvent {
	seq: number;
	ts: number;
	type: string;
	nodeId?: string;
	summary: string;
	data: Record<string, unknown>;
}

export interface BoardDeliveryReceipt {
	recipientAgentId: string;
	via: string;
	ts: number;
}

export interface SteerEventRow {
	seq: number;
	ts: number;
	steerId: string;
	fromAgentId: string;
	fromHandle?: string;
	targetAgentId: string;
	targetHandle?: string;
	steerType: string;
	sourcePostId?: string;
	body: string;
	via: string;
}

export interface RedditTelemetryStats {
	publicPosts: number;
	dmCount: number;
	steerCount: number;
	reactionCount: number;
	flairsByKind: Record<string, number>;
}

export interface RunTelemetry {
	totalEvents: number;
	lastSeq: number;
	firstEventTs: number | null;
	lastEventTs: number | null;
	eventCounts: Record<string, number>;
	tokens: {
		total: number;
		input: number;
		output: number;
		cached: number;
		cacheWrite: number;
		reasoning: number;
		usd: number;
		cacheHitRate: number | null;
		turns: number;
	};
	timing: {
		wallMs: number;
		activeMs: number;
		workerComputeMs: number;
		execMs: number;
		providerWaitMs: number;
		parkedWaitMs: number;
		waitedMs: number;
	};
	toolStats: {
		totalCalls: number;
		mcpCalls: number;
		errors: number;
		topTools: Array<{ tool: string; calls: number; errors: number; avgDurationMs: number | null }>;
	};
	byProvider: ProviderTelemetryRow[];
	byRole: RoleTelemetryRow[];
	byAgent: Record<string, AgentTelemetrySummary>;
	families: FamilyTelemetryRow[];
	crossovers: CrossoverEdge[];
	subtopologies: SubtopologySpan[];
	spendSeries: SpendPoint[];
	jev: JevTelemetry;
	spendBreakdown: SpendBreakdown;
	boardDeliveries: Record<string, BoardDeliveryReceipt[]>;
	steers: SteerEventRow[];
	redditStats: RedditTelemetryStats;
	quotaEvents: QuotaGovernorEvent[];
	milestones: MilestoneEvent[];
	boundsHistory: Array<{ seq: number; ts: number; data: Record<string, unknown> }>;
}

const EXTRACURRICULAR_META: Record<
	Exclude<SpendSubcategory, "worker" | "planner">,
	{ label: string; description: string }
> = {
	bound_analyst: {
		label: "Roofline Bound Analyst",
		description: "First-principles ceiling & bottleneck orientation / mid-run refinements",
	},
	dreamer: {
		label: "Field Guide / Dreamer",
		description: "Wave-boundary Field Guide LLM consolidation",
	},
	reviewer: {
		label: "Trust Reviewers & Adjudicators",
		description: "Blind independent verification, transcript audits & tie-breaking",
	},
	integrator: {
		label: "Integrators & Conflict Repair",
		description: "Semantic merge, refinery conflict resolvers & trunk repair",
	},
	sidekick: {
		label: "Sidekick Explorers",
		description: "Disposable read-only codebase exploration helpers",
	},
	wrapup: {
		label: "Closeout / Wrap-up",
		description: "Final director wrap-up & closeout synthesis",
	},
};

export function classifyAgentSpendCategory(agent?: Pick<AgentRecord, "handle" | "role">): {
	group: SpendGroup;
	subcategory: SpendSubcategory;
} {
	const handle = (agent?.handle ?? "").toLowerCase();
	const role = (agent?.role ?? "").toLowerCase();
	if (handle.startsWith("bound-analyst") || handle.includes("roofline")) {
		return { group: "extracurricular", subcategory: "bound_analyst" };
	}
	if (handle === "dreamer" || handle.startsWith("dreamer-")) {
		return { group: "extracurricular", subcategory: "dreamer" };
	}
	if (role === "reviewer" || handle.includes("reviewer") || handle.includes("adjudicator")) {
		return { group: "extracurricular", subcategory: "reviewer" };
	}
	if (
		role === "integrator" ||
		handle.includes("integrator") ||
		handle.endsWith("-resolver") ||
		handle.endsWith("-repair")
	) {
		return { group: "extracurricular", subcategory: "integrator" };
	}
	if (role === "explorer" || handle.startsWith("sidekick")) {
		return { group: "extracurricular", subcategory: "sidekick" };
	}
	if (handle.includes("wrapup")) {
		return { group: "extracurricular", subcategory: "wrapup" };
	}
	if (role === "planner" || role === "root") {
		return { group: "orchestration", subcategory: "planner" };
	}
	return { group: "core_worker", subcategory: "worker" };
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

function emptyAgentSummary(agentId: string, agent?: Pick<AgentRecord, "handle" | "role">): AgentTelemetrySummary {
	const cat = classifyAgentSpendCategory(agent);
	return {
		agentId,
		spendGroup: cat.group,
		spendSubcategory: cat.subcategory,
		turns: 0,
		tokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		cachedTokens: 0,
		cacheWriteTokens: 0,
		reasoningTokens: 0,
		cacheHitRate: null,
		usd: 0,
		execMs: 0,
		providerWaitMs: 0,
		parkedWaitMs: 0,
		toolCalls: 0,
		mcpCalls: 0,
		toolErrors: 0,
		handoffs: 0,
		compactions: 0,
		stalls: 0,
		escalations: 0,
	};
}

function downsampleSeries<T>(points: T[], maxPoints: number): T[] {
	if (points.length <= maxPoints) return points;
	const out: T[] = [];
	const step = (points.length - 1) / (maxPoints - 1);
	for (let i = 0; i < maxPoints; i++) {
		out.push(points[Math.round(i * step)]!);
	}
	return out;
}

export function buildRunTelemetry(params: {
	run: Run;
	agents: readonly AgentRecord[];
	posts: readonly BoardPost[];
	dms?: readonly DirectMessage[];
	findings: readonly Finding[];
	quotas: readonly ProviderQuotaRecord[];
	events: readonly HarnessEvent[];
	jobs?: readonly Job[];
}): RunTelemetry {
	const { run, agents, posts, dms = [], findings, quotas, events, jobs = [] } = params;

	const agentMap = new Map<string, AgentRecord>();
	const byAgentMap = new Map<string, AgentTelemetrySummary>();
	for (const a of agents) {
		agentMap.set(a.id, a);
		const summary = emptyAgentSummary(a.id, a);
		summary.turns = a.turns || 0;
		summary.tokens = num(a.spent?.tokens);
		summary.usd = num(a.spent?.usd);
		summary.execMs = num(a.spent?.exec_ms);
		summary.providerWaitMs = num(a.spent?.provider_wait_ms);
		summary.parkedWaitMs = num(a.spent?.parked_wait_ms);
		byAgentMap.set(a.id, summary);
	}

	const getAgentSummary = (id: string): AgentTelemetrySummary => {
		let s = byAgentMap.get(id);
		if (!s) {
			s = emptyAgentSummary(id, agentMap.get(id));
			byAgentMap.set(id, s);
		}
		return s;
	};

	const providerMap = new Map<string, ProviderTelemetryRow & { modelSet: Set<string>; agentSet: Set<string> }>();
	const getProvider = (driverId: string) => {
		const key = driverId || "unknown";
		let row = providerMap.get(key);
		if (!row) {
			row = {
				driverId: key,
				models: [],
				agents: 0,
				turns: 0,
				tokens: 0,
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				cacheWriteTokens: 0,
				reasoningTokens: 0,
				usd: 0,
				execMs: 0,
				providerWaitMs: 0,
				errors: 0,
				retries: 0,
				cooldowns: 0,
				drained: 0,
				quotaState: "unknown",
				modelSet: new Set<string>(),
				agentSet: new Set<string>(),
			};
			providerMap.set(key, row);
		}
		return row;
	};

	for (const a of agents) {
		const p = getProvider(a.driverId);
		p.agentSet.add(a.id);
		if (a.model) p.modelSet.add(a.model);
	}
	for (const q of quotas) {
		const p = getProvider(q.driverId);
		p.quotaState = q.state;
		p.errors = Math.max(p.errors, q.consecutiveErrors || 0);
		if (q.state === "cooldown") {
			p.cooldownUntil = q.cooldownUntil;
			p.quotaReason = q.reason;
		} else if (q.state === "drained") {
			p.quotaReason = q.reason;
		}
	}

	const familyMap = new Map<string, FamilyTelemetryRow>();
	const ensureFamily = (id: string, fallbackName?: string, channel?: string, depth = 1): FamilyTelemetryRow => {
		let fam = familyMap.get(id);
		if (!fam) {
			const agentNamed = agentMap.get(id)?.handle;
			fam = {
				id,
				name: fallbackName || (id === "root" ? "root" : agentNamed || id),
				channel: channel || (id === "root" ? "swarm" : `team-${id}`),
				depth: id === "root" ? 0 : depth,
				status: "active",
				bestScore: null,
				agentIds: [],
				runningAgents: 0,
				doneAgents: 0,
				parkedAgents: 0,
				failedAgents: 0,
				turns: 0,
				tokens: 0,
				inputTokens: 0,
				cachedTokens: 0,
				outputTokens: 0,
				reasoningTokens: 0,
				usd: 0,
				execMs: 0,
				postCount: 0,
				findingCount: 0,
				acceptedFindings: 0,
			};
			familyMap.set(id, fam);
		}
		return fam;
	};

	const crossoverMap = new Map<string, CrossoverEdge>();
	const subtopoMap = new Map<string, SubtopologySpan>();
	const toolCounts = new Map<string, { calls: number; errors: number; durSum: number; durCount: number }>();

	const jevCalls: JevDecisionCall[] = [];
	const jevPurposeMap = new Map<string, JevPurposeRow>();
	const jevProviderSet = new Set<string>();
	const jevModelSet = new Set<string>();
	const boardDeliveriesMap = new Map<string, BoardDeliveryReceipt[]>();
	const steers: SteerEventRow[] = [];
	let jevTotalQuestions = 0;
	let jevTotalInputTokens = 0;
	let jevTotalOutputTokens = 0;
	let jevTotalUsd = 0;
	let jevTotalLatencyMs = 0;

	const eventCounts: Record<string, number> = {};
	const spendSeriesRaw: SpendPoint[] = [];
	const quotaEvents: QuotaGovernorEvent[] = [];
	const milestones: MilestoneEvent[] = [];
	const boundsHistory: Array<{ seq: number; ts: number; data: Record<string, unknown> }> = [];

	let totalTokens = 0;
	let totalInput = 0;
	let totalOutput = 0;
	let totalCached = 0;
	let totalCacheWrite = 0;
	let totalReasoning = 0;
	let totalUsd = 0;
	let totalTurns = 0;
	let totalToolCalls = 0;
	let totalMcpCalls = 0;
	let totalToolErrors = 0;
	let hasBudgetCharged = false;
	let hasAgentTurnUsage = false;

	const liveAgents = new Set<string>();

	let cumTokens = 0;
	let cumInput = 0;
	let cumCached = 0;
	let cumOutput = 0;
	let cumReasoning = 0;
	let cumUsd = 0;

	// Track per-agent event-level accumulation so we reconcile cleanly with agent.spent
	const agentEventTokens = new Map<string, number>();
	const agentEventUsd = new Map<string, number>();
	const agentEventTurns = new Map<string, number>();

	for (const ev of events) {
		eventCounts[ev.type] = (eventCounts[ev.type] ?? 0) + 1;
		const d = ev.data ?? {};
		const nodeId = ev.nodeId ?? str(d.agentId);

		if (nodeId) {
			const s = getAgentSummary(nodeId);
			s.lastActivityAt = ev.ts;
			s.lastEventType = ev.type;
		}

		switch (ev.type) {
			case "agent.spawned": {
				const aid = str(d.agentId) ?? nodeId;
				if (aid) {
					liveAgents.add(aid);
					getAgentSummary(aid).lastEventSummary = `Spawned as ${str(d.role) ?? "worker"} on ${str(d.driverId) ?? "driver"}`;
				}
				break;
			}
			case "agent.status": {
				const aid = nodeId;
				const st = str(d.status);
				if (aid && st) {
					if (st === "running") liveAgents.add(aid);
					else if (st === "done" || st === "failed" || st === "stopped" || st === "stalled") liveAgents.delete(aid);
					getAgentSummary(aid).lastEventSummary = `Status → ${st}${str(d.reason) ? ` (${str(d.reason)!.slice(0, 90)})` : ""}`;
				}
				break;
			}
			case "budget.charged": {
				hasBudgetCharged = true;
				const aid = str(d.agentId) ?? nodeId;
				const driverId = str(d.driverId) ?? (aid ? agentMap.get(aid)?.driverId : undefined) ?? "unknown";
				const model = str(d.model) ?? (aid ? agentMap.get(aid)?.model : undefined);
				const inp = num(d.inputTokens);
				const out = num(d.outputTokens);
				const cached = num(d.cachedTokens);
				const cacheWrite = num(d.cacheWriteTokens);
				const reasoning = num(d.reasoningTokens);
				const tok = num(d.tokens) || inp + out + cached + cacheWrite;
				const usd = num(d.usd);

				totalTokens += tok;
				totalInput += inp;
				totalOutput += out;
				totalCached += cached;
				totalCacheWrite += cacheWrite;
				totalReasoning += reasoning;
				totalUsd += usd;

				cumTokens += tok;
				cumInput += inp;
				cumCached += cached;
				cumOutput += out;
				cumReasoning += reasoning;
				cumUsd += usd;

				const prov = getProvider(driverId);
				prov.tokens += tok;
				prov.inputTokens += inp;
				prov.outputTokens += out;
				prov.cachedTokens += cached;
				prov.cacheWriteTokens += cacheWrite;
				prov.reasoningTokens += reasoning;
				prov.usd += usd;
				if (model) prov.modelSet.add(model);

				if (aid) {
					const s = getAgentSummary(aid);
					s.inputTokens += inp;
					s.outputTokens += out;
					s.cachedTokens += cached;
					s.cacheWriteTokens += cacheWrite;
					s.reasoningTokens += reasoning;
					agentEventTokens.set(aid, (agentEventTokens.get(aid) ?? 0) + tok);
					agentEventUsd.set(aid, (agentEventUsd.get(aid) ?? 0) + usd);
				}

				const famId = aid ? agentMap.get(aid)?.subtreeId : undefined;
				spendSeriesRaw.push({
					seq: ev.seq,
					ts: ev.ts,
					cumTokens,
					cumInputTokens: cumInput,
					cumCachedTokens: cumCached,
					cumOutputTokens: cumOutput,
					cumReasoningTokens: cumReasoning,
					cumUsd,
					deltaTokens: tok,
					deltaUsd: usd,
					activeAgents: Math.max(liveAgents.size, 1),
					agentId: aid,
					driverId,
					familyId: famId,
				});
				break;
			}
			case "agent.turn": {
				totalTurns += 1;
				const aid = nodeId;
				const driverId = str(d.driverId) ?? (aid ? agentMap.get(aid)?.driverId : undefined) ?? "unknown";
				const model = str(d.model) ?? (aid ? agentMap.get(aid)?.model : undefined);
				const prov = getProvider(driverId);
				prov.turns += 1;
				prov.execMs += num(d.execMs) || num(d.durationMs);
				prov.providerWaitMs += num(d.providerWaitMs);
				if (model) prov.modelSet.add(model);
				if (str(d.error)) prov.errors += 1;

				if (aid) {
					const s = getAgentSummary(aid);
					agentEventTurns.set(aid, (agentEventTurns.get(aid) ?? 0) + 1);
					if (str(d.status)) s.lastTurnStatus = str(d.status);
					if (str(d.diffSha)) s.lastDiffSha = str(d.diffSha);
					s.lastEventSummary = `Turn #${num(d.turn) || agentEventTurns.get(aid) || 1}${str(d.status) ? ` (${str(d.status)})` : ""}${str(d.error) ? ` · error: ${str(d.error)!.slice(0, 70)}` : ""}`;
				}

				// Fallback if a trace recorded agent.turn without budget.charged
				const tok = num(d.totalTokens);
				if (tok > 0) hasAgentTurnUsage = true;
				break;
			}
			case "driver.tool_call":
			case "mcp.tool_call": {
				const tool = str(d.tool) ?? "unknown";
				const isMcp = ev.type === "mcp.tool_call" || Boolean(d.isMcp);
				const argsPreview = str(d.argsPreview);
				totalToolCalls += 1;
				if (isMcp) totalMcpCalls += 1;
				const tc = toolCounts.get(tool) ?? { calls: 0, errors: 0, durSum: 0, durCount: 0 };
				tc.calls += 1;
				toolCounts.set(tool, tc);
				if (nodeId) {
					const s = getAgentSummary(nodeId);
					s.toolCalls += 1;
					if (isMcp) s.mcpCalls += 1;
					s.lastTool = tool;
					s.lastToolArgs = argsPreview?.slice(0, 120);
					s.lastToolAt = ev.ts;
					s.lastEventSummary = `${tool}${argsPreview ? ` · ${argsPreview.slice(0, 90)}` : ""}`;
				}
				break;
			}
			case "decision.evaluated": {
				const purpose = str(d.purpose) ?? "decision";
				const provider = str(d.provider) ?? "typesafe-jev";
				const model = str(d.model) ?? "jev";
				const questionCount = num(d.questionCount) || 1;
				const inputTokens = num(d.inputTokens);
				const outputTokens = num(d.outputTokens);
				const usd = num(d.usd);
				const latencyMs = num(d.latencyMs);
				const choice = str(d.choice);
				const confidence = typeof d.confidence === "number" && Number.isFinite(d.confidence) ? d.confidence : undefined;
				const probabilities =
					d.probabilities && typeof d.probabilities === "object" && !Array.isArray(d.probabilities)
						? (d.probabilities as Record<string, number>)
						: undefined;

				jevProviderSet.add(provider);
				jevModelSet.add(model);
				jevTotalQuestions += questionCount;
				jevTotalInputTokens += inputTokens;
				jevTotalOutputTokens += outputTokens;
				jevTotalUsd += usd;
				jevTotalLatencyMs += latencyMs;

				const pRow = jevPurposeMap.get(purpose) ?? {
					purpose,
					calls: 0,
					questions: 0,
					inputTokens: 0,
					usd: 0,
					totalLatencyMs: 0,
					avgLatencyMs: 0,
				};
				pRow.calls += 1;
				pRow.questions += questionCount;
				pRow.inputTokens += inputTokens;
				pRow.usd += usd;
				pRow.totalLatencyMs += latencyMs;
				pRow.avgLatencyMs = Math.round(pRow.totalLatencyMs / pRow.calls);
				jevPurposeMap.set(purpose, pRow);

				jevCalls.push({
					seq: ev.seq,
					ts: ev.ts,
					purpose,
					provider,
					model,
					questionCount,
					inputTokens,
					outputTokens,
					usd,
					latencyMs,
					choice,
					confidence,
					probabilities,
					nodeId,
				});
				break;
			}
			case "driver.tool_result":
			case "mcp.tool_result": {
				const tool = str(d.tool) ?? "unknown";
				const isError = Boolean(d.isError);
				const dur = num(d.durationMs);
				const tc = toolCounts.get(tool) ?? { calls: 0, errors: 0, durSum: 0, durCount: 0 };
				if (isError) {
					totalToolErrors += 1;
					tc.errors += 1;
					if (nodeId) getAgentSummary(nodeId).toolErrors += 1;
				}
				if (dur > 0) {
					tc.durSum += dur;
					tc.durCount += 1;
				}
				toolCounts.set(tool, tc);
				break;
			}
			case "board.delivered": {
				const postId = str(d.postId);
				const recipientAgentId = str(d.recipientAgentId) ?? nodeId;
				const via = str(d.via) ?? "delivered";
				if (postId && recipientAgentId) {
					const arr = boardDeliveriesMap.get(postId) ?? [];
					if (!arr.some((x) => x.recipientAgentId === recipientAgentId)) {
						arr.push({ recipientAgentId, via, ts: ev.ts });
						boardDeliveriesMap.set(postId, arr);
					}
				}
				break;
			}
			case "dm.delivered": {
				const dmId = str(d.dmId);
				const recipientAgentId = str(d.recipientAgentId) ?? nodeId;
				const via = str(d.via) ?? "delivered";
				if (dmId && recipientAgentId) {
					const arr = boardDeliveriesMap.get(dmId) ?? [];
					if (!arr.some((x) => x.recipientAgentId === recipientAgentId)) {
						arr.push({ recipientAgentId, via, ts: ev.ts });
						boardDeliveriesMap.set(dmId, arr);
					}
				}
				break;
			}
			case "agent.steered": {
				const fromAgentId = str(d.fromAgentId) ?? "os";
				const from = str(d.fromHandle) ?? fromAgentId;
				const targetAgentId = str(d.targetAgentId) ?? nodeId ?? "agent";
				const target = str(d.targetHandle) ?? agentMap.get(targetAgentId)?.handle ?? targetAgentId;
				const steerType = str(d.steerType) ?? "steer";
				const body = str(d.body) ?? "";
				const bodyPreview = body.replace(/\s+/g, " ").slice(0, 120);
				steers.push({
					seq: ev.seq,
					ts: ev.ts,
					steerId: str(d.steerId) ?? `str-${ev.seq}`,
					fromAgentId,
					fromHandle: from,
					targetAgentId,
					targetHandle: target,
					steerType,
					sourcePostId: str(d.sourcePostId),
					body,
					via: str(d.via) ?? "mcp_piggyback",
				});
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId: targetAgentId,
					summary: `Steered @${target} (${steerType} from @${from}): ${bodyPreview}`,
					data: d,
				});
				break;
			}
			case "driver.error": {
				const driverId = str(d.driverId) ?? (nodeId ? agentMap.get(nodeId)?.driverId : undefined) ?? "unknown";
				getProvider(driverId).errors += 1;
				break;
			}
			case "quota.retry":
			case "quota.cooldown":
			case "quota.drained":
			case "governor.scaled": {
				const driverId = str(d.driverId);
				if (driverId) {
					const p = getProvider(driverId);
					if (ev.type === "quota.retry") p.retries += 1;
					if (ev.type === "quota.cooldown") p.cooldowns += 1;
					if (ev.type === "quota.drained") p.drained += 1;
				}
				let detail = "";
				if (ev.type === "quota.retry") {
					detail = `attempt #${num(d.attempt)} · wait ${num(d.waitMs)}ms · ${str(d.reason) ?? ""}`;
				} else if (ev.type === "quota.cooldown") {
					detail = `${str(d.reason) ?? "cooldown"} (until ${new Date(num(d.until)).toLocaleTimeString()})`;
				} else if (ev.type === "quota.drained") {
					detail = str(d.reason) ?? "drained";
				} else {
					detail = `window ${num(d.prevWindow)} → ${num(d.nextWindow)} · free ${Math.round(num(d.freeMemMb))}MB · cpu ${num(d.cpuLoadRatio).toFixed(2)} · ${str(d.reason) ?? ""}`;
				}
				quotaEvents.push({ seq: ev.seq, ts: ev.ts, type: ev.type, driverId, detail, data: d });
				break;
			}
			case "evolution.family_launched": {
				const fid = str(d.familyId);
				if (fid) {
					const chan = str(d.channel) ?? `team-${fid}`;
					const fam = ensureFamily(fid, str(d.name), chan, num(d.depth) || 1);
					fam.name = str(d.name) ?? fam.name;
					fam.channel = chan;
					fam.parentFamilyId = str(d.parentFamilyId) ?? fam.parentFamilyId;
					fam.directorAgentId = str(d.directorAgentId) ?? nodeId;
					fam.hypothesis = str(d.hypothesis);
					fam.nicheTag = str(d.nicheTag);
					fam.depth = num(d.depth) || fam.depth;
					fam.launchedAt = ev.ts;
					milestones.push({
						seq: ev.seq,
						ts: ev.ts,
						type: ev.type,
						nodeId,
						summary: `Launched family ${fam.name}${fam.nicheTag ? ` [${fam.nicheTag}]` : ""}`,
						data: d,
					});
				}
				break;
			}
			case "evolution.family_pruned": {
				const fid = str(d.familyId);
				if (fid) {
					const fam = ensureFamily(fid);
					fam.status = "pruned";
					fam.pruneReason = str(d.reason);
					if (typeof d.bestScore === "number") {
						fam.bestScore = fam.bestScore === null ? d.bestScore : Math.max(fam.bestScore, d.bestScore);
					}
					milestones.push({
						seq: ev.seq,
						ts: ev.ts,
						type: ev.type,
						nodeId,
						summary: `Pruned family ${fam.name}: ${str(d.reason) ?? ""}`,
						data: d,
					});
				}
				break;
			}
			case "evolution.crossover_started": {
				const cid = str(d.crossoverId) ?? `xover-${ev.seq}`;
				crossoverMap.set(cid, {
					crossoverId: cid,
					parentA: str(d.parentA) ?? "",
					parentB: str(d.parentB) ?? "",
					branchA: str(d.branchA) ?? "",
					branchB: str(d.branchB) ?? "",
					mode: str(d.mode) ?? "direct",
					completed: false,
					ts: ev.ts,
				});
				break;
			}
			case "evolution.crossover_completed": {
				const cid = str(d.crossoverId) ?? `xover-${ev.seq}`;
				const existing = crossoverMap.get(cid) ?? {
					crossoverId: cid,
					parentA: str(d.parentA) ?? "",
					parentB: str(d.parentB) ?? "",
					branchA: "",
					branchB: "",
					mode: "direct",
					completed: true,
					ts: ev.ts,
				};
				existing.completed = true;
				existing.beatBothParents = Boolean(d.beatBothParents);
				if (typeof d.childScore === "number") existing.childScore = d.childScore;
				if (typeof d.parentMaxScore === "number") existing.parentMaxScore = d.parentMaxScore;
				existing.findingId = str(d.findingId);
				crossoverMap.set(cid, existing);
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Crossover ${cid}: ${existing.beatBothParents ? "beat both parents" : "completed"}${existing.childScore !== undefined ? ` (${existing.childScore})` : ""}`,
					data: d,
				});
				break;
			}
			case "topology.spawned": {
				const subId = str(d.subtreeId) ?? `sub-${ev.seq}`;
				subtopoMap.set(subId, {
					parentAgentId: str(d.parentAgentId) ?? nodeId ?? "",
					topology: str(d.topology) ?? "unknown",
					subtreeId: subId,
					depth: num(d.depth) || 1,
					goalPreview: str(d.goalPreview) ?? "",
					status: "running",
					startedAt: ev.ts,
				});
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Spawned sub-topology ${str(d.topology) ?? ""} (${subId})`,
					data: d,
				});
				break;
			}
			case "topology.completed": {
				const subId = str(d.subtreeId);
				if (subId) {
					const existing = subtopoMap.get(subId);
					if (existing) {
						existing.status = str(d.status) ?? "done";
						if (typeof d.bestScore === "number") existing.bestScore = d.bestScore;
						existing.branch = str(d.branch);
						existing.completedAt = ev.ts;
					}
				}
				break;
			}
			case "bound.estimated": {
				boundsHistory.push({ seq: ev.seq, ts: ev.ts, data: d });
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Bound estimate (${str(d.metricName) ?? "score"}): hard=${d.hardCeiling ?? "—"} paradigm=${d.paradigmCeiling ?? d.estimatedCeiling ?? "—"}`,
					data: d,
				});
				break;
			}
			case "bound.paradigm_shift": {
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Paradigm shift at gen ${num(d.generation)}: ${str(d.targetAssumption) ?? ""}`,
					data: d,
				});
				break;
			}
			case "phase.changed": {
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Phase ${str(d.from) ? `${str(d.from)} → ` : ""}${str(d.to) ?? ""}${str(d.reason) ? ` · ${str(d.reason)}` : ""}`,
					data: d,
				});
				break;
			}
			case "adaptive.morphed": {
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Topology morphed ${str(d.from) ?? ""} → ${str(d.to) ?? ""}: ${str(d.reason) ?? ""}`,
					data: d,
				});
				break;
			}
			case "agent.handoff": {
				if (nodeId) getAgentSummary(nodeId).handoffs += 1;
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Handoff ${str(d.fromDriver) ?? ""} → ${str(d.toDriver) ?? ""} (${str(d.reasonKind) ?? "handoff"})`,
					data: d,
				});
				break;
			}
			case "agent.compacted": {
				if (nodeId) getAgentSummary(nodeId).compactions += 1;
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Compacted (${str(d.strategy) ?? ""}): ${num(d.beforeTokens)} → ${num(d.afterTokens)} tok`,
					data: d,
				});
				break;
			}
			case "agent.stalled": {
				if (nodeId) getAgentSummary(nodeId).stalls += 1;
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Stalled: ${str(d.reason) ?? ""}`,
					data: d,
				});
				break;
			}
			case "agent.escalated": {
				if (nodeId) getAgentSummary(nodeId).escalations += 1;
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `Escalated ${str(d.fromDriver) ?? ""} → ${str(d.toDriver) ?? ""}: ${str(d.reason) ?? ""}`,
					data: d,
				});
				break;
			}
			case "researcher.checkpoint":
			case "run.paused":
			case "run.resumed":
			case "run.control_applied":
			case "run.nominated": {
				milestones.push({
					seq: ev.seq,
					ts: ev.ts,
					type: ev.type,
					nodeId,
					summary: `${ev.type}: ${str(d.reason) ?? str(d.trigger) ?? str(d.findingId) ?? str(d.type) ?? ""}`,
					data: d,
				});
				break;
			}
		}
	}

	// If no budget.charged events existed, fall back to agent.turn events for series/totals
	if (!hasBudgetCharged && hasAgentTurnUsage) {
		for (const ev of events) {
			if (ev.type !== "agent.turn") continue;
			const d = ev.data ?? {};
			const aid = ev.nodeId;
			const driverId = str(d.driverId) ?? (aid ? agentMap.get(aid)?.driverId : undefined) ?? "unknown";
			const inp = num(d.inputTokens);
			const out = num(d.outputTokens);
			const cached = num(d.cachedTokens);
			const cacheWrite = num(d.cacheWriteTokens);
			const reasoning = num(d.reasoningTokens);
			const tok = num(d.totalTokens) || inp + out + cached + cacheWrite;
			const usd = num(d.usd);
			totalTokens += tok;
			totalInput += inp;
			totalOutput += out;
			totalCached += cached;
			totalCacheWrite += cacheWrite;
			totalReasoning += reasoning;
			totalUsd += usd;
			cumTokens += tok;
			cumInput += inp;
			cumCached += cached;
			cumOutput += out;
			cumReasoning += reasoning;
			cumUsd += usd;
			const prov = getProvider(driverId);
			prov.tokens += tok;
			prov.inputTokens += inp;
			prov.outputTokens += out;
			prov.cachedTokens += cached;
			prov.cacheWriteTokens += cacheWrite;
			prov.reasoningTokens += reasoning;
			prov.usd += usd;
			if (aid) {
				const s = getAgentSummary(aid);
				s.inputTokens += inp;
				s.outputTokens += out;
				s.cachedTokens += cached;
				s.cacheWriteTokens += cacheWrite;
				s.reasoningTokens += reasoning;
				agentEventTokens.set(aid, (agentEventTokens.get(aid) ?? 0) + tok);
				agentEventUsd.set(aid, (agentEventUsd.get(aid) ?? 0) + usd);
			}
			spendSeriesRaw.push({
				seq: ev.seq,
				ts: ev.ts,
				cumTokens,
				cumInputTokens: cumInput,
				cumCachedTokens: cumCached,
				cumOutputTokens: cumOutput,
				cumReasoningTokens: cumReasoning,
				cumUsd,
				deltaTokens: tok,
				deltaUsd: usd,
				activeAgents: 1,
				agentId: aid,
				driverId,
				familyId: aid ? agentMap.get(aid)?.subtreeId : undefined,
			});
		}
	}

	// Reconcile per-agent summaries, role aggregates, families, and spend buckets
	const roleMap = new Map<string, RoleTelemetryRow>();
	const extraCatMap = new Map<SpendSubcategory, ExtracurricularRow>();
	const groupTotals: Record<
		SpendGroup,
		{
			agents: number;
			turns: number;
			tokens: number;
			inputTokens: number;
			cachedTokens: number;
			outputTokens: number;
			reasoningTokens: number;
			usd: number;
			execMs: number;
		}
	> = {
		core_worker: { agents: 0, turns: 0, tokens: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, usd: 0, execMs: 0 },
		orchestration: { agents: 0, turns: 0, tokens: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, usd: 0, execMs: 0 },
		extracurricular: { agents: 0, turns: 0, tokens: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, usd: 0, execMs: 0 },
	};
	let execMsTotal = 0;
	let providerWaitTotal = 0;
	let parkedWaitTotal = 0;

	for (const a of agents) {
		const s = getAgentSummary(a.id);
		const cat = classifyAgentSpendCategory(a);
		s.spendGroup = cat.group;
		s.spendSubcategory = cat.subcategory;
		const evTok = agentEventTokens.get(a.id) ?? 0;
		const evUsd = agentEventUsd.get(a.id) ?? 0;
		const evTurns = agentEventTurns.get(a.id) ?? 0;
		s.tokens = Math.max(s.tokens, evTok);
		s.usd = Math.max(s.usd, evUsd);
		s.turns = Math.max(s.turns, evTurns);
		const cacheDenom = s.inputTokens + s.cachedTokens;
		s.cacheHitRate = cacheDenom > 0 ? s.cachedTokens / cacheDenom : null;

		execMsTotal += s.execMs;
		providerWaitTotal += s.providerWaitMs;
		parkedWaitTotal += s.parkedWaitMs;

		const gt = groupTotals[cat.group];
		gt.agents += 1;
		gt.turns += s.turns;
		gt.tokens += s.tokens;
		gt.inputTokens += s.inputTokens;
		gt.cachedTokens += s.cachedTokens;
		gt.outputTokens += s.outputTokens;
		gt.reasoningTokens += s.reasoningTokens;
		gt.usd += s.usd;
		gt.execMs += s.execMs;

		if (cat.group === "extracurricular") {
			const subKey = cat.subcategory as Exclude<SpendSubcategory, "worker" | "planner">;
			const meta = EXTRACURRICULAR_META[subKey];
			const ex = extraCatMap.get(subKey) ?? {
				id: subKey,
				label: meta.label,
				description: meta.description,
				agents: 0,
				running: 0,
				turns: 0,
				tokens: 0,
				inputTokens: 0,
				cachedTokens: 0,
				outputTokens: 0,
				reasoningTokens: 0,
				usd: 0,
				execMs: 0,
				agentIds: [],
			};
			ex.agents += 1;
			if (a.status === "running") ex.running += 1;
			ex.turns += s.turns;
			ex.tokens += s.tokens;
			ex.inputTokens += s.inputTokens;
			ex.cachedTokens += s.cachedTokens;
			ex.outputTokens += s.outputTokens;
			ex.reasoningTokens += s.reasoningTokens;
			ex.usd += s.usd;
			ex.execMs += s.execMs;
			ex.agentIds.push(a.id);
			extraCatMap.set(subKey, ex);
		}

		const roleRow = roleMap.get(a.role) ?? {
			role: a.role,
			agents: 0,
			running: 0,
			turns: 0,
			tokens: 0,
			usd: 0,
			execMs: 0,
		};
		roleRow.agents += 1;
		if (a.status === "running") roleRow.running += 1;
		roleRow.turns += s.turns;
		roleRow.tokens += s.tokens;
		roleRow.usd += s.usd;
		roleRow.execMs += s.execMs;
		roleMap.set(a.role, roleRow);

		// Attach agent to family
		const famId = a.subtreeId || "root";
		const fam = ensureFamily(
			famId,
			famId === "root" ? "root" : agentMap.get(famId)?.handle || famId,
			a.boardChannel,
			a.depth ?? (famId === "root" ? 0 : 1),
		);
		if (!fam.agentIds.includes(a.id)) fam.agentIds.push(a.id);
		if (a.status === "running") fam.runningAgents += 1;
		else if (a.status === "done") fam.doneAgents += 1;
		else if (a.status === "parked" || a.status === "pending") fam.parkedAgents += 1;
		else fam.failedAgents += 1;
		fam.turns += s.turns;
		fam.tokens += s.tokens;
		fam.inputTokens += s.inputTokens;
		fam.cachedTokens += s.cachedTokens;
		fam.outputTokens += s.outputTokens;
		fam.reasoningTokens += s.reasoningTokens;
		fam.usd += s.usd;
		fam.execMs += s.execMs;
		if (s.lastActivityAt && (!fam.lastActivityAt || s.lastActivityAt > fam.lastActivityAt)) {
			fam.lastActivityAt = s.lastActivityAt;
		}
	}

	// Reconcile public board posts and findings into families (matching subtreeId OR target channel; excluding legacy DMs)
	const familyByChannel = new Map<string, FamilyTelemetryRow>();
	for (const fam of familyMap.values()) {
		if (fam.channel) familyByChannel.set(fam.channel.replace(/^#+/, ""), fam);
	}
	for (const post of posts) {
		if (post.isDm || post.channel === "dm" || post.board === "dm") continue;
		const postChan = (post.channel ?? post.board ?? "").replace(/^#+/, "");
		const author = agentMap.get(post.authorAgentId);
		const fam =
			(postChan ? familyByChannel.get(postChan) : undefined) ??
			familyMap.get(post.subtreeId || author?.subtreeId || "root");
		if (fam) fam.postCount += 1;
	}
	for (const f of findings) {
		const author = agentMap.get(f.authorAgentId);
		const famId = author?.subtreeId || "root";
		const fam = familyMap.get(famId);
		if (fam) {
			fam.findingCount += 1;
			if (f.status === "accepted") fam.acceptedFindings += 1;
			const score = typeof f.score === "number" ? f.score : f.submissions.at(-1)?.score;
			if (typeof score === "number" && Number.isFinite(score)) {
				fam.bestScore = fam.bestScore === null ? score : Math.max(fam.bestScore, score);
			}
		}
	}
	for (const fam of familyMap.values()) {
		if (fam.status === "active" && fam.runningAgents === 0 && run.status !== "running" && fam.agentIds.length > 0) {
			fam.status = "done";
		}
		// Compute concise subtree summary and live activity preview
		const famAgents = fam.agentIds.map((id) => agentMap.get(id)).filter((x): x is AgentRecord => Boolean(x));
		const runningPreview = famAgents
			.filter((a) => a.status === "running")
			.slice(0, 3)
			.map((a) => {
				const st = byAgentMap.get(a.id);
				return `${a.handle}: ${st?.lastTool ?? st?.lastEventSummary ?? "running"}`;
			});
		if (runningPreview.length > 0) {
			fam.activeWorkPreview = runningPreview.join(" · ");
		} else {
			const recent = [...famAgents].sort((a, b) => (byAgentMap.get(b.id)?.lastActivityAt ?? b.updatedAt) - (byAgentMap.get(a.id)?.lastActivityAt ?? a.updatedAt))[0];
			if (recent) {
				const st = byAgentMap.get(recent.id);
				fam.activeWorkPreview = `${recent.handle} (${recent.status})${st?.lastTool ? ` · last: ${st.lastTool}` : ""}`;
			}
		}
		const director = fam.directorAgentId ? agentMap.get(fam.directorAgentId) : undefined;
		const summarizedAgent =
			(director?.summary ? director : undefined) ??
			[...famAgents].sort((a, b) => b.updatedAt - a.updatedAt).find((a) => Boolean(a.summary?.trim()));
		if (summarizedAgent?.summary) {
			fam.latestSummary = summarizedAgent.summary;
		} else {
			const topFinding = findings
				.filter((f) => (agentMap.get(f.authorAgentId)?.subtreeId || "root") === fam.id)
				.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || b.updatedAt - a.updatedAt)[0];
			if (topFinding) {
				fam.latestSummary = `${topFinding.claim}${topFinding.summary ? ` — ${topFinding.summary}` : ""}`;
			} else if (fam.hypothesis) {
				fam.latestSummary = fam.hypothesis;
			}
		}
	}

	// Reconcile run-level totals if store.spent is higher than event sum (e.g. truncated events)
	const runSpentTokens = num(run.spent?.tokens);
	const runSpentUsd = num(run.spent?.usd);
	if (runSpentTokens > totalTokens) totalTokens = runSpentTokens;
	if (runSpentUsd > totalUsd) totalUsd = runSpentUsd;

	const jevTokensTotal = jevTotalInputTokens + jevTotalOutputTokens;
	const jev: JevTelemetry = {
		calls: jevCalls.length,
		questions: jevTotalQuestions,
		inputTokens: jevTotalInputTokens,
		outputTokens: jevTotalOutputTokens,
		usd: jevTotalUsd,
		totalLatencyMs: jevTotalLatencyMs,
		avgLatencyMs: jevCalls.length > 0 ? Math.round(jevTotalLatencyMs / jevCalls.length) : 0,
		providers: [...jevProviderSet].sort(),
		models: [...jevModelSet].sort(),
		byPurpose: [...jevPurposeMap.values()].sort((a, b) => b.inputTokens - a.inputTokens || b.calls - a.calls),
		recentCalls: jevCalls.slice(-100),
	};

	// Extract non-token compute units from run.spent and jobs
	const KNOWN_SPENT_KEYS = new Set([
		"tokens",
		"usd",
		"active_ms",
		"worker_compute_ms",
		"waited_ms",
		"provider_waited_ms",
		"parked_waited_ms",
		"exec_ms",
		"provider_wait_ms",
		"parked_wait_ms",
	]);
	const computeUnits: Record<string, number> = {};
	if (run.spent) {
		for (const [k, v] of Object.entries(run.spent)) {
			if (!KNOWN_SPENT_KEYS.has(k) && typeof v === "number" && Number.isFinite(v) && v > 0) {
				computeUnits[k] = (computeUnits[k] ?? 0) + v;
			}
		}
	}
	for (const j of jobs) {
		if (typeof j.unitsUsed === "number" && Number.isFinite(j.unitsUsed) && j.unitsUsed > 0) {
			const poolKey = `job:${j.spec.pool}`;
			computeUnits[poolKey] = (computeUnits[poolKey] ?? 0) + j.unitsUsed;
		}
	}

	const attributedAgentTokens =
		groupTotals.core_worker.tokens + groupTotals.orchestration.tokens + groupTotals.extracurricular.tokens;
	const attributedAgentUsd =
		groupTotals.core_worker.usd + groupTotals.orchestration.usd + groupTotals.extracurricular.usd;
	const unattributedTokens = Math.max(0, totalTokens - attributedAgentTokens);
	const unattributedUsd = Math.max(0, totalUsd - attributedAgentUsd);

	const grandTotalTokens = Math.max(totalTokens, attributedAgentTokens) + jevTokensTotal;
	const grandTotalUsd = Math.max(totalUsd, attributedAgentUsd) + jevTotalUsd;
	const shareDenom = Math.max(1, grandTotalTokens);

	const buckets: SpendBucketRow[] = [
		{
			id: "core_worker",
			label: "Core Workers",
			agents: groupTotals.core_worker.agents,
			callsOrTurns: groupTotals.core_worker.turns,
			tokens: groupTotals.core_worker.tokens,
			inputTokens: groupTotals.core_worker.inputTokens,
			cachedTokens: groupTotals.core_worker.cachedTokens,
			outputTokens: groupTotals.core_worker.outputTokens,
			reasoningTokens: groupTotals.core_worker.reasoningTokens,
			usd: groupTotals.core_worker.usd,
			execMs: groupTotals.core_worker.execMs,
			shareOfTotalTokens: groupTotals.core_worker.tokens / shareDenom,
		},
		{
			id: "orchestration",
			label: "Directors & Planners",
			agents: groupTotals.orchestration.agents,
			callsOrTurns: groupTotals.orchestration.turns,
			tokens: groupTotals.orchestration.tokens,
			inputTokens: groupTotals.orchestration.inputTokens,
			cachedTokens: groupTotals.orchestration.cachedTokens,
			outputTokens: groupTotals.orchestration.outputTokens,
			reasoningTokens: groupTotals.orchestration.reasoningTokens,
			usd: groupTotals.orchestration.usd,
			execMs: groupTotals.orchestration.execMs,
			shareOfTotalTokens: groupTotals.orchestration.tokens / shareDenom,
		},
		{
			id: "extracurricular",
			label: "Extracurricular (Aux)",
			agents: groupTotals.extracurricular.agents,
			callsOrTurns: groupTotals.extracurricular.turns,
			tokens: groupTotals.extracurricular.tokens,
			inputTokens: groupTotals.extracurricular.inputTokens,
			cachedTokens: groupTotals.extracurricular.cachedTokens,
			outputTokens: groupTotals.extracurricular.outputTokens,
			reasoningTokens: groupTotals.extracurricular.reasoningTokens,
			usd: groupTotals.extracurricular.usd,
			execMs: groupTotals.extracurricular.execMs,
			shareOfTotalTokens: groupTotals.extracurricular.tokens / shareDenom,
		},
		{
			id: "jev",
			label: "Jev (System-1)",
			agents: 0,
			callsOrTurns: jev.calls,
			tokens: jevTokensTotal,
			inputTokens: jev.inputTokens,
			cachedTokens: 0,
			outputTokens: jev.outputTokens,
			reasoningTokens: 0,
			usd: jev.usd,
			execMs: jev.totalLatencyMs,
			shareOfTotalTokens: jevTokensTotal / shareDenom,
		},
	];
	if (unattributedTokens > 0 || unattributedUsd > 0) {
		buckets.push({
			id: "unattributed",
			label: "Unattributed / System",
			agents: 0,
			callsOrTurns: 0,
			tokens: unattributedTokens,
			inputTokens: 0,
			cachedTokens: 0,
			outputTokens: 0,
			reasoningTokens: 0,
			usd: unattributedUsd,
			execMs: 0,
			shareOfTotalTokens: unattributedTokens / shareDenom,
		});
	}

	const spendBreakdown: SpendBreakdown = {
		grandTotalTokens,
		grandTotalUsd,
		agentTokens: totalTokens,
		agentUsd: totalUsd,
		jevTokens: jevTokensTotal,
		jevUsd: jevTotalUsd,
		extracurricularTokens: groupTotals.extracurricular.tokens,
		extracurricularUsd: groupTotals.extracurricular.usd,
		buckets,
		extracurricularByCategory: [...extraCatMap.values()].sort((a, b) => b.tokens - a.tokens || b.agents - a.agents),
		computeUnits,
	};

	const globalCacheDenom = totalInput + totalCached;
	const cacheHitRate = globalCacheDenom > 0 ? totalCached / globalCacheDenom : null;

	const byProvider: ProviderTelemetryRow[] = [...providerMap.values()]
		.map(({ modelSet, agentSet, ...rest }) => ({
			...rest,
			models: [...modelSet].sort(),
			agents: agentSet.size,
		}))
		.sort((a, b) => b.tokens - a.tokens || b.turns - a.turns);

	const byRole = [...roleMap.values()].sort((a, b) => b.tokens - a.tokens || b.agents - a.agents);

	const families = [...familyMap.values()].sort((a, b) => {
		if (a.depth !== b.depth) return a.depth - b.depth;
		return (a.launchedAt ?? 0) - (b.launchedAt ?? 0) || b.tokens - a.tokens;
	});

	const topTools = [...toolCounts.entries()]
		.map(([tool, st]) => ({
			tool,
			calls: st.calls,
			errors: st.errors,
			avgDurationMs: st.durCount > 0 ? Math.round(st.durSum / st.durCount) : null,
		}))
		.sort((a, b) => b.calls - a.calls)
		.slice(0, 16);

	const firstEventTs = events.length > 0 ? events[0]!.ts : null;
	const lastEventTs = events.length > 0 ? events[events.length - 1]!.ts : null;
	const wallMs = Math.max(0, (run.updatedAt || Date.now()) - (run.createdAt || firstEventTs || Date.now()));

	const byAgent: Record<string, AgentTelemetrySummary> = {};
	for (const [k, v] of byAgentMap.entries()) byAgent[k] = v;

	const boardDeliveries: Record<string, BoardDeliveryReceipt[]> = {};
	for (const [k, v] of boardDeliveriesMap.entries()) boardDeliveries[k] = v;

	const flairsByKind: Record<string, number> = {};
	let publicPostsCount = 0;
	let legacyDmCount = 0;
	let reactionCount = 0;
	for (const p of posts) {
		if (p.isDm || p.channel === "dm" || p.board === "dm") {
			legacyDmCount += 1;
			continue;
		}
		publicPostsCount += 1;
		const k = p.kind ?? "update";
		flairsByKind[k] = (flairsByKind[k] ?? 0) + 1;
		if (p.reactions) {
			for (const list of Object.values(p.reactions)) {
				if (Array.isArray(list)) reactionCount += list.length;
			}
		}
	}
	const redditStats: RedditTelemetryStats = {
		publicPosts: publicPostsCount,
		dmCount: dms.length + legacyDmCount,
		steerCount: steers.length,
		reactionCount,
		flairsByKind,
	};

	return {
		totalEvents: events.length,
		lastSeq: events.length > 0 ? events[events.length - 1]!.seq : 0,
		firstEventTs,
		lastEventTs,
		eventCounts,
		tokens: {
			total: totalTokens,
			input: totalInput,
			output: totalOutput,
			cached: totalCached,
			cacheWrite: totalCacheWrite,
			reasoning: totalReasoning,
			usd: totalUsd,
			cacheHitRate,
			turns: Math.max(totalTurns, agents.reduce((acc, a) => acc + (a.turns || 0), 0)),
		},
		timing: {
			wallMs,
			activeMs: num(run.spent?.active_ms) || wallMs,
			workerComputeMs: num(run.spent?.worker_compute_ms) || execMsTotal,
			execMs: execMsTotal,
			providerWaitMs: num(run.spent?.provider_waited_ms) || providerWaitTotal,
			parkedWaitMs: num(run.spent?.parked_waited_ms) || parkedWaitTotal,
			waitedMs: num(run.spent?.waited_ms) || providerWaitTotal + parkedWaitTotal,
		},
		toolStats: {
			totalCalls: totalToolCalls,
			mcpCalls: totalMcpCalls,
			errors: totalToolErrors,
			topTools,
		},
		byProvider,
		byRole,
		byAgent,
		families,
		crossovers: [...crossoverMap.values()],
		subtopologies: [...subtopoMap.values()],
		spendSeries: downsampleSeries(spendSeriesRaw, 240),
		jev,
		spendBreakdown,
		boardDeliveries,
		steers: steers.slice(-200),
		redditStats,
		quotaEvents: quotaEvents.slice(-100),
		milestones: milestones.slice(-150),
		boundsHistory,
	};
}

export function loadRunTelemetryFromStore(store: Store, run: Run): RunTelemetry {
	return buildRunTelemetry({
		run,
		agents: store.list("agents", { runId: run.id }),
		posts: store.list("posts", { runId: run.id }),
		dms: store.list("dms", { runId: run.id }),
		findings: store.list("findings", { runId: run.id }),
		quotas: store.list("quotas", { runId: run.id }),
		events: store.events(run.id),
		jobs: store.list("jobs", { runId: run.id }),
	});
}
