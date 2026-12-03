import type { AgentRecord, BoardPost, Finding, HarnessEvent, ProviderQuotaRecord, Run, Store } from "@one-piece/core";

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
	lastToolAt?: number;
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
	turns: number;
	tokens: number;
	usd: number;
	postCount: number;
	findingCount: number;
	acceptedFindings: number;
	launchedAt?: number;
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
	quotaEvents: QuotaGovernorEvent[];
	milestones: MilestoneEvent[];
	boundsHistory: Array<{ seq: number; ts: number; data: Record<string, unknown> }>;
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.length > 0 ? v : undefined;
}

function emptyAgentSummary(agentId: string): AgentTelemetrySummary {
	return {
		agentId,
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
	findings: readonly Finding[];
	quotas: readonly ProviderQuotaRecord[];
	events: readonly HarnessEvent[];
}): RunTelemetry {
	const { run, agents, posts, findings, quotas, events } = params;

	const agentMap = new Map<string, AgentRecord>();
	const byAgentMap = new Map<string, AgentTelemetrySummary>();
	for (const a of agents) {
		agentMap.set(a.id, a);
		const summary = emptyAgentSummary(a.id);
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
			s = emptyAgentSummary(id);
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
			fam = {
				id,
				name: fallbackName || (id === "root" ? "root" : id),
				channel: channel || (id === "root" ? "swarm" : `team-${id}`),
				depth: id === "root" ? 0 : depth,
				status: "active",
				bestScore: null,
				agentIds: [],
				runningAgents: 0,
				turns: 0,
				tokens: 0,
				usd: 0,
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
		}

		switch (ev.type) {
			case "agent.spawned": {
				const aid = str(d.agentId) ?? nodeId;
				if (aid) liveAgents.add(aid);
				break;
			}
			case "agent.status": {
				const aid = nodeId;
				const st = str(d.status);
				if (aid && st) {
					if (st === "running") liveAgents.add(aid);
					else if (st === "done" || st === "failed" || st === "stopped" || st === "stalled") liveAgents.delete(aid);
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
					s.lastToolAt = ev.ts;
				}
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
					const fam = ensureFamily(fid, str(d.name), `team-${fid}`, num(d.depth) || 1);
					fam.name = str(d.name) ?? fam.name;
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

	// Reconcile per-agent summaries and role aggregates
	const roleMap = new Map<string, RoleTelemetryRow>();
	let execMsTotal = 0;
	let providerWaitTotal = 0;
	let parkedWaitTotal = 0;

	for (const a of agents) {
		const s = getAgentSummary(a.id);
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
		const fam = ensureFamily(famId, famId === "root" ? "root" : famId, a.boardChannel, a.depth ?? (famId === "root" ? 0 : 1));
		if (!fam.agentIds.includes(a.id)) fam.agentIds.push(a.id);
		if (a.status === "running") fam.runningAgents += 1;
		fam.turns += s.turns;
		fam.tokens += s.tokens;
		fam.usd += s.usd;
	}

	// Reconcile posts and findings into families
	for (const post of posts) {
		const author = agentMap.get(post.authorAgentId);
		const famId = post.subtreeId || author?.subtreeId || "root";
		const fam = familyMap.get(famId);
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
	}

	// Reconcile run-level totals if store.spent is higher than event sum (e.g. truncated events)
	const runSpentTokens = num(run.spent?.tokens);
	const runSpentUsd = num(run.spent?.usd);
	if (runSpentTokens > totalTokens) totalTokens = runSpentTokens;
	if (runSpentUsd > totalUsd) totalUsd = runSpentUsd;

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
		findings: store.list("findings", { runId: run.id }),
		quotas: store.list("quotas", { runId: run.id }),
		events: store.events(run.id),
	});
}
