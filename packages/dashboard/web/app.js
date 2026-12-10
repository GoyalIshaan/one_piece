		// @ts-check

		/**
		 * @typedef {{ title: string; text: string; rubric?: string }} Goal
		 * @typedef {{ id: string; topology: string; status: string; statusReason?: string; goal: Goal; budget?: Record<string, number>; spent?: Record<string, number>; nominatedFindingId?: string; nominatedRevision?: number; createdAt: number; updatedAt: number; config?: Record<string, unknown> }} RunRecord
		 * @typedef {{ id: string; runId: string; handle: string; role: string; driverId: string; model?: string; parentAgentId?: string; subtreeId?: string; boardChannel?: string; depth?: number; taskId?: string; workspace?: string; branch?: string; turns: number; spent?: Record<string, number>; summary?: string; status: string; statusReason?: string; createdAt: number; updatedAt: number }} AgentRecord
		 * @typedef {{ id: string; title: string; description: string; role?: string; status: string; dependsOn: string[]; leaseOwner?: string; completedBy?: string; ownedPaths?: string[]; result?: string; findingId?: string; createdAt: number; updatedAt: number }} TaskRecord
		 * @typedef {{ postId: string; reason: string }} BoardReference
		 * @typedef {{ id: string; board?: string; channel?: string; topic: string; kind?: string; subtreeId?: string; visibility?: string; authorAgentId: string; authorHandle?: string; toAgentIds?: string[]; mentions?: string[]; isDm?: boolean; aboutPostId?: string; readBy?: string[]; summary?: string; body: string; artifactIds?: string[]; references?: BoardReference[]; parentPostId?: string; replyToId?: string; quotedPostId?: string; threadId?: string; labels?: Record<string, string>; reactions?: Partial<Record<"useful" | "confirm" | "dispute", string[]>>; supersedes?: string; supersededBy?: string; editedAt?: number; outdated?: boolean; outdatedReason?: string; createdAt: number }} BoardPost
		 * @typedef {{ id: string; runId?: string; conversationKey: string; threadId?: string; replyToId?: string; fromAgentId: string; fromHandle?: string; toAgentIds: string[]; toHandles?: string[]; body: string; aboutPostId?: string; artifactIds?: string[]; readBy?: string[]; seq: number; createdAt: number }} DirectMessage
		 * @typedef {{ checker: string; status: string; message: string; score?: number; durationMs?: number }} CheckReceipt
		 * @typedef {{ revision: number; claim: string; summary: string; score?: number; treeSha?: string; checks: CheckReceipt[]; at: number }} FindingSubmission
		 * @typedef {{ round: number; revision: number; reviewerAgentId: string; reviewerDriverId?: string; lens?: string; verdict: string; message: string; confidence?: number; at: number }} ReviewRound
		 * @typedef {{ id: string; authorAgentId: string; authorDriverId?: string; taskId?: string; claim: string; summary: string; evidence: string[]; level: string; score?: number; status: string; confidence?: number; submissions: FindingSubmission[]; rounds: ReviewRound[]; buildsOn: string[]; createdAt: number; updatedAt: number }} FindingRecord
		 * @typedef {{ id: string; nodeId: string; taskId?: string; spec: { pool: string; command: string; label?: string }; status: string; exitCode?: number; unitsUsed?: number; queuedAt: number; startedAt?: number; finishedAt?: number; failureDetail?: string; receipt?: { durationMs?: number } }} JobRecord
		 * @typedef {{ id: string; driverId: string; state: string; cooldownUntil?: number; reason?: string; consecutiveErrors: number; updatedAt: number }} QuotaRecord
		 * @typedef {{ id: string; kind: string; title: string; markdown: string; nominatedFindingId?: string; createdAt: number }} ReportRecord
		 * @typedef {{ seq: number; ts: number; runId?: string; type: string; nodeId?: string; data: Record<string, unknown> }} RunEvent
		 * @typedef {{ driverId: string; models: string[]; agents: number; turns: number; tokens: number; inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number; reasoningTokens: number; usd: number; execMs: number; providerWaitMs: number; errors: number; retries: number; cooldowns: number; drained: number; quotaState: string; cooldownUntil?: number; quotaReason?: string }} ProviderRow
		 * @typedef {{ role: string; agents: number; running: number; turns: number; tokens: number; usd: number; execMs: number }} RoleRow
		 * @typedef {{ agentId: string; spendGroup: "core_worker" | "orchestration" | "extracurricular"; spendSubcategory: string; turns: number; tokens: number; inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number; reasoningTokens: number; cacheHitRate: number | null; usd: number; execMs: number; providerWaitMs: number; parkedWaitMs: number; toolCalls: number; mcpCalls: number; toolErrors: number; lastTool?: string; lastToolArgs?: string; lastToolAt?: number; lastEventType?: string; lastEventSummary?: string; lastActivityAt?: number; lastTurnStatus?: string; lastDiffSha?: string; handoffs: number; compactions: number; stalls: number; escalations: number }} AgentTelemetry
		 * @typedef {{ id: string; parentFamilyId?: string; directorAgentId?: string; name: string; hypothesis?: string; nicheTag?: string; channel: string; depth: number; status: string; pruneReason?: string; bestScore: number | null; agentIds: string[]; runningAgents: number; doneAgents: number; parkedAgents: number; failedAgents: number; turns: number; tokens: number; inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; usd: number; execMs: number; postCount: number; findingCount: number; acceptedFindings: number; launchedAt?: number; lastActivityAt?: number; latestSummary?: string; activeWorkPreview?: string }} FamilyRow
		 * @typedef {{ crossoverId: string; parentA: string; parentB: string; branchA: string; branchB: string; mode: string; completed: boolean; beatBothParents?: boolean; childScore?: number; parentMaxScore?: number; findingId?: string; ts: number }} CrossoverEdge
		 * @typedef {{ parentAgentId: string; topology: string; subtreeId: string; depth: number; goalPreview: string; status: string; bestScore?: number; branch?: string; startedAt: number; completedAt?: number }} SubtopologySpan
		 * @typedef {{ seq: number; ts: number; cumTokens: number; cumInputTokens: number; cumCachedTokens: number; cumOutputTokens: number; cumReasoningTokens: number; cumUsd: number; deltaTokens: number; deltaUsd: number; activeAgents: number; agentId?: string; driverId?: string; familyId?: string }} SpendPoint
		 * @typedef {{ seq: number; ts: number; purpose: string; provider: string; model: string; questionCount: number; inputTokens: number; outputTokens: number; usd: number; latencyMs: number; choice?: string; confidence?: number; probabilities?: Record<string, number>; nodeId?: string }} JevDecisionCall
		 * @typedef {{ purpose: string; calls: number; questions: number; inputTokens: number; usd: number; totalLatencyMs: number; avgLatencyMs: number }} JevPurposeRow
		 * @typedef {{ calls: number; questions: number; inputTokens: number; outputTokens: number; usd: number; totalLatencyMs: number; avgLatencyMs: number; providers: string[]; models: string[]; byPurpose: JevPurposeRow[]; recentCalls: JevDecisionCall[] }} JevTelemetry
		 * @typedef {{ id: string; label: string; agents: number; callsOrTurns: number; tokens: number; inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; usd: number; execMs: number; shareOfTotalTokens: number }} SpendBucketRow
		 * @typedef {{ id: string; label: string; description: string; agents: number; running: number; turns: number; tokens: number; inputTokens: number; cachedTokens: number; outputTokens: number; reasoningTokens: number; usd: number; execMs: number; agentIds: string[] }} ExtracurricularRow
		 * @typedef {{ grandTotalTokens: number; grandTotalUsd: number; agentTokens: number; agentUsd: number; jevTokens: number; jevUsd: number; extracurricularTokens: number; extracurricularUsd: number; buckets: SpendBucketRow[]; extracurricularByCategory: ExtracurricularRow[]; computeUnits: Record<string, number> }} SpendBreakdown
		 * @typedef {{ seq: number; ts: number; type: string; driverId?: string; detail: string; data: Record<string, unknown> }} QuotaEvent
		 * @typedef {{ seq: number; ts: number; type: string; nodeId?: string; summary: string; data: Record<string, unknown> }} MilestoneEvent
		 * @typedef {{ recipientAgentId: string; via: string; ts: number }} BoardDeliveryReceipt
		 * @typedef {{ seq: number; ts: number; steerId: string; fromAgentId: string; fromHandle?: string; targetAgentId: string; targetHandle?: string; steerType: string; sourcePostId?: string; body: string; via: string }} SteerEventRow
		 * @typedef {{ publicPosts: number; dmCount: number; steerCount: number; reactionCount: number; flairsByKind: Record<string, number> }} RedditTelemetryStats
		 * @typedef {{ totalEvents: number; lastSeq: number; firstEventTs: number | null; lastEventTs: number | null; eventCounts: Record<string, number>; tokens: { total: number; input: number; output: number; cached: number; cacheWrite: number; reasoning: number; usd: number; cacheHitRate: number | null; turns: number }; timing: { wallMs: number; activeMs: number; workerComputeMs: number; execMs: number; providerWaitMs: number; parkedWaitMs: number; waitedMs: number }; toolStats: { totalCalls: number; mcpCalls: number; errors: number; topTools: Array<{ tool: string; calls: number; errors: number; avgDurationMs: number | null }> }; byProvider: ProviderRow[]; byRole: RoleRow[]; byAgent: Record<string, AgentTelemetry>; families: FamilyRow[]; crossovers: CrossoverEdge[]; subtopologies: SubtopologySpan[]; spendSeries: SpendPoint[]; jev: JevTelemetry; spendBreakdown: SpendBreakdown; boardDeliveries: Record<string, BoardDeliveryReceipt[]>; steers?: SteerEventRow[]; redditStats?: RedditTelemetryStats; quotaEvents: QuotaEvent[]; milestones: MilestoneEvent[]; boundsHistory: Array<{ seq: number; ts: number; data: Record<string, unknown> }> }} RunTelemetry
		 * @typedef {{ run: RunRecord; controlState: string; controlCommands: Array<{ id: string; issuedBy: string; createdAt: number; payload: Record<string, unknown> }>; latestBound: Record<string, unknown> | null; agents: AgentRecord[]; tasks: TaskRecord[]; posts: BoardPost[]; dms?: DirectMessage[]; findings: FindingRecord[]; jobs: JobRecord[]; quotas: QuotaRecord[]; reports: ReportRecord[]; telemetry: RunTelemetry }} RunDetail
		 * @typedef {{ agent: AgentRecord; totalEvents: number; events: RunEvent[]; tasks: TaskRecord[]; findings: FindingRecord[]; posts: BoardPost[]; dms?: DirectMessage[]; jobs: JobRecord[] }} AgentDetailPayload
		 * @typedef {{ name: string; path: string; markdown: string }} CheckpointBrief
		 */

		const state = {
			/** @type {RunRecord[]} */
			runs: [],
			/** @type {string | null} */
			selectedRunId: null,
			/** @type {RunDetail | null} */
			detail: null,
			/** @type {CheckpointBrief[]} */
			briefs: [],
			/** @type {"topology" | "board" | "spend" | "telemetry" | "evals"} */
			activeTab: "topology",
			/** @type {"stream" | "work" | "systems" | "reports"} */
			telemetrySubtab: "stream",
			/** @type {string | null} */
			selectedFamilyId: null,
			/** @type {"none" | "agent" | "subtree"} */
			inspectorMode: "none",
			/** @type {string | null} */
			selectedAgentId: null,
			/** @type {string | null} */
			inspectorSubtreeId: null,
			/** @type {string | null} */
			inspectorReturnSubtreeId: null,
			/** @type {AgentDetailPayload | null} */
			agentDetail: null,
			/** @type {RunEvent[]} */
			liveEvents: [],
			sseConnected: false,
			ssePaused: false,
			/** @type {EventSource | null} */
			eventSource: null,
			lastEventSeq: 0,
			// Topology controls & pan/zoom
			topoScale: 1,
			topoTx: 0,
			topoTy: 0,
			topoInitializedForRun: "",
			/** @type {"all" | "running" | "done" | "parked" | "failed"} */
			topoStatusFilter: "all",
			topoSearch: "",
			topoHighlightAux: false,
			// Reddit-like Message Board state
			/** @type {string} "all" | "swarm" | "__dm__" | "subtree:<id>" | "chan:<name>" */
			boardScope: "all",
			/** @type {"hot" | "new" | "top" | "old"} */
			boardSort: "hot",
			boardKind: "all",
			boardTopic: "",
			boardAuthor: "all",
			boardSearch: "",
			boardShowOutdated: true,
			/** @type {string | null} */
			boardActiveThreadId: null,
			/** @type {string | null} */
			boardActiveDmKey: null,
			/** @type {Set<string>} */
			expandedFeedPosts: new Set(),
			/** @type {Set<string>} */
			collapsedComments: new Set(),
			// Spend filters
			spendCategoryFilter: "all",
			// Telemetry event filters
			evCategory: "all",
			evTypeFilter: "",
			evAgentFilter: "all",
			evSearch: "",
			/** @type {Set<number>} */
			expandedEventSeqs: new Set(),
			/** @type {number | null} */
			refreshTimer: null,
		};

		// --- Formatting & Label Helpers ---

		/** @param {unknown} v */
		function esc(v) {
			return String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] || ch));
		}

		/** @param {string} text */
		function renderLightMarkdown(text) {
			const safe = esc(text);
			return safe
				.replace(/^### (.+)$/gm, "<strong style=\"display:block;margin-top:6px;\">$1</strong>")
				.replace(/^## (.+)$/gm, "<strong style=\"display:block;font-size:13.5px;margin-top:6px;\">$1</strong>")
				.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
				.replace(/`([^`\n]+)`/g, "<code class=\"mono\" style=\"background:var(--vellum);padding:1px 4px;border-radius:3px;\">$1</code>");
		}

		/** @param {number} n */
		function fmtTokens(n) {
			if (!Number.isFinite(n) || n === 0) return "0";
			if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
			if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
			if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
			return String(Math.round(n));
		}

		/** @param {number} n */
		function fmtUsd(n) {
			if (!Number.isFinite(n) || n === 0) return "$0.00";
			if (n < 0.01) return `$${n.toFixed(4)}`;
			return `$${n.toFixed(2)}`;
		}

		/** @param {number} ms */
		function fmtDuration(ms) {
			if (!Number.isFinite(ms) || ms <= 0) return "0s";
			if (ms < 1000) return `${Math.round(ms)}ms`;
			const sec = Math.round(ms / 1000);
			if (sec < 60) return `${sec}s`;
			const min = Math.floor(sec / 60);
			const remS = sec % 60;
			if (min < 60) return `${min}m ${remS}s`;
			const hr = Math.floor(min / 60);
			const remM = min % 60;
			return `${hr}h ${remM}m`;
		}

		/** @param {number | null | undefined} rate */
		function fmtPct(rate) {
			if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
			return `${(rate * 100).toFixed(1)}%`;
		}

		/** @param {number | undefined} ts */
		function fmtTime(ts) {
			if (!ts) return "—";
			const d = new Date(ts);
			return d.toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
		}

		/** @param {number | undefined} ts */
		function fmtRelOffset(ts) {
			const start = state.detail?.run.createdAt || state.detail?.telemetry.firstEventTs;
			if (!ts || !start) return fmtTime(ts);
			const diff = ts - start;
			if (diff < 0) return fmtTime(ts);
			return `+${fmtDuration(diff)}`;
		}

		/** @param {string} status */
		function statusBadge(status) {
			const safe = status || "unknown";
			return `<span class="st st-${esc(safe)}">${esc(safe)}</span>`;
		}

		/** @param {string} subcat */
		function spendSubcategoryLabel(subcat) {
			switch (subcat) {
				case "bound_analyst": return "Bound Analyst";
				case "dreamer": return "Dreamer";
				case "reviewer": return "Reviewer";
				case "integrator": return "Integrator";
				case "sidekick": return "Sidekick";
				case "wrapup": return "Wrap-up";
				case "planner": return "Planner / Director";
				default: return "Core Worker";
			}
		}

		/** @param {string | undefined} agentId */
		function agentHandle(agentId) {
			if (!agentId) return "system";
			const a = state.detail?.agents.find((x) => x.id === agentId);
			return a ? a.handle : agentId;
		}

		/** @param {string | undefined} agentId */
		function agentButton(agentId) {
			if (!agentId) return `<span class="muted">system</span>`;
			return `<button class="agent-link" data-open-agent="${esc(agentId)}">${esc(agentHandle(agentId))}</button>`;
		}

		/** @param {BoardPost} p */
		function isDmPost(p) {
			return Boolean(p.isDm) || (p.channel || p.board || "").toLowerCase() === "dm";
		}

		/** @param {BoardPost} p */
		function postChannelName(p) {
			if (isDmPost(p)) return "dm";
			return p.channel || p.board || "swarm";
		}

		/** @param {string} familyId */
		function familyLabel(familyId) {
			const fam = state.detail?.telemetry.families.find((f) => f.id === familyId);
			return fam ? fam.name : familyId;
		}

		/** @param {string} type */
		function eventCategory(type) {
			if (type === "decision.evaluated") return "decisions";
			if (type.startsWith("driver.tool") || type.startsWith("mcp.tool") || type === "codemode.executed") return "tools";
			if (type === "agent.turn" || type === "budget.charged" || type === "agent.spawned" || type === "agent.status") return "turns";
			if (type.startsWith("board.") || type.startsWith("dm.")) return "board";
			if (type.startsWith("finding.") || type === "run.nominated") return "findings";
			if (type.startsWith("evolution.") || type.startsWith("topology.") || type.startsWith("bound.") || type.startsWith("adaptive.") || type === "phase.changed") return "evolution";
			if (type.startsWith("quota.") || type.startsWith("governor.")) return "quotas";
			if (type === "agent.steered" || type.startsWith("run.") || type.includes("error") || type.includes("stalled") || type.includes("handoff") || type.includes("compacted") || type.includes("escalated") || type.startsWith("researcher.")) return "control";
			return "other";
		}

		/** @param {RunEvent} ev */
		function summarizeEvent(ev) {
			const d = ev.data || {};
			switch (ev.type) {
				case "decision.evaluated": {
					const choice = typeof d.choice === "string" ? ` → ${d.choice}` : "";
					const conf = typeof d.confidence === "number" ? ` (${(d.confidence * 100).toFixed(0)}%)` : "";
					return `Jev [${String(d.purpose || "decision")}] ${String(d.model || "")} · ${String(d.questionCount || 1)}q · ${fmtTokens(Number(d.inputTokens || 0))} tok · ${fmtDuration(Number(d.latencyMs || 0))}${choice}${conf}`;
				}
				case "driver.tool_call":
				case "mcp.tool_call": {
					const preview = typeof d.argsPreview === "string" ? d.argsPreview.slice(0, 110) : "";
					return `${String(d.tool || "tool")} ${preview}`;
				}
				case "driver.tool_result":
				case "mcp.tool_result": {
					const dur = typeof d.durationMs === "number" ? ` · ${fmtDuration(d.durationMs)}` : "";
					const err = d.isError ? " [ERROR]" : "";
					const out = typeof d.outputPreview === "string" ? ` · ${d.outputPreview.slice(0, 90)}` : "";
					return `${String(d.tool || "tool")}${err}${dur}${out}`;
				}
				case "agent.turn": {
					const tok = typeof d.totalTokens === "number" ? fmtTokens(d.totalTokens) : "0";
					const dur = typeof d.durationMs === "number" ? fmtDuration(d.durationMs) : "";
					const cache = typeof d.cacheHitRate === "number" ? ` · cache ${fmtPct(d.cacheHitRate)}` : "";
					const err = typeof d.error === "string" ? ` · ERR: ${d.error.slice(0, 70)}` : "";
					return `turn #${String(d.turn ?? "?")} · ${String(d.driverId || "")}${d.model ? `/${String(d.model)}` : ""} · ${tok} tok · ${dur}${cache}${err}`;
				}
				case "budget.charged": {
					const tok = typeof d.tokens === "number" ? fmtTokens(d.tokens) : "0";
					const usd = typeof d.usd === "number" && d.usd > 0 ? ` · ${fmtUsd(d.usd)}` : "";
					const cached = typeof d.cachedTokens === "number" && d.cachedTokens > 0 ? ` (cached ${fmtTokens(d.cachedTokens)})` : "";
					return `${String(d.driverId || "")} +${tok} tok${cached}${usd}`;
				}
				case "agent.spawned":
					return `spawned ${String(d.role || "")} on ${String(d.driverId || "")}${d.model ? `/${String(d.model)}` : ""}`;
				case "agent.status":
					return `status → ${String(d.status || "")}${d.reason ? ` (${String(d.reason).slice(0, 80)})` : ""}`;
				case "board.posted":
					return `[${String(d.channel || "swarm")}${d.kind ? ` · ${String(d.kind)}` : ""}] #${String(d.topic || "")} by @${String(d.authorHandle || d.authorAgentId || "")}`;
				case "board.delivered":
					return `delivered ${String(d.postId || "")} → @${agentHandle(String(d.recipientAgentId || ""))} via ${String(d.via || "")}`;
				case "board.reacted":
					return `@${agentHandle(String(d.actorAgentId || ""))} ${d.removed ? "removed" : "reacted"} ${String(d.reaction || "")} on ${String(d.postId || "")}`;
				case "dm.sent": {
					const toList = Array.isArray(d.toHandles) && d.toHandles.length
						? d.toHandles.map((h) => `@${String(h)}`).join(", ")
						: Array.isArray(d.toAgentIds)
							? d.toAgentIds.map((id) => `@${agentHandle(String(id))}`).join(", ")
							: "";
					return `private DM @${String(d.fromHandle || d.fromAgentId || "")} → ${toList}${d.aboutPostId ? ` (re ${String(d.aboutPostId).slice(-8)})` : ""}`;
				}
				case "dm.delivered":
					return `DM ${String(d.dmId || "")} delivered → @${agentHandle(String(d.recipientAgentId || ""))} via ${String(d.via || "")}`;
				case "dm.read": {
					const n = Array.isArray(d.dmIds) ? d.dmIds.length : 1;
					return `@${agentHandle(String(d.readerAgentId || ""))} read ${n} DM${n === 1 ? "" : "s"}`;
				}
				case "agent.steered":
					return `steer (${String(d.steerType || "steer")}) @${String(d.fromHandle || d.fromAgentId || "os")} → @${String(d.targetHandle || agentHandle(String(d.targetAgentId || "")))}${d.sourcePostId ? ` [ref ${String(d.sourcePostId).slice(-8)}]` : ""}: ${String(d.body || "").slice(0, 100)}`;
				case "finding.reported":
					return `rev ${String(d.revision ?? 1)} [${String(d.level || "")}] ${String(d.claim || "").slice(0, 100)}`;
				case "finding.verification":
					return `${String(d.scope || "check")} ${String(d.status || "")}${typeof d.score === "number" ? ` score=${d.score}` : ""} · ${String(d.message || "").slice(0, 80)}`;
				case "finding.verdict":
					return `verdict ${String(d.verdict || "")}${typeof d.confidence === "number" ? ` (${(d.confidence * 100).toFixed(0)}%)` : ""}`;
				case "evolution.family_launched":
					return `family ${String(d.name || d.familyId || "")} [${String(d.nicheTag || "")}]`;
				case "evolution.family_pruned":
					return `pruned ${String(d.familyId || "")}: ${String(d.reason || "")}`;
				case "quota.retry":
					return `${String(d.driverId || "")} retry #${String(d.attempt ?? 1)} wait ${String(d.waitMs ?? 0)}ms · ${String(d.reason || "")}`;
				case "quota.cooldown":
				case "quota.drained":
					return `${String(d.driverId || "")} ${ev.type.split(".")[1]} · ${String(d.reason || "")}`;
				case "governor.scaled":
					return `${String(d.driverId || "")} window ${String(d.prevWindow)} → ${String(d.nextWindow)} (free ${Math.round(Number(d.freeMemMb || 0))}MB)`;
				case "bound.estimated":
					return `${String(d.metricName || "score")}: hard=${String(d.hardCeiling ?? "—")} paradigm=${String(d.paradigmCeiling ?? d.estimatedCeiling ?? "—")}`;
				case "phase.changed":
					return `${d.from ? `${String(d.from)} → ` : ""}${String(d.to || "")}${d.reason ? ` · ${String(d.reason)}` : ""}`;
				case "adaptive.morphed":
					return `${String(d.from || "")} → ${String(d.to || "")}: ${String(d.reason || "")}`;
				case "agent.handoff":
					return `${String(d.fromDriver || "")} → ${String(d.toDriver || "")} (${String(d.reasonKind || "handoff")})`;
				case "agent.compacted":
					return `${String(d.strategy || "")} ${fmtTokens(Number(d.beforeTokens || 0))} → ${fmtTokens(Number(d.afterTokens || 0))} tok`;
				default:
					return JSON.stringify(d).slice(0, 120);
			}
		}

		// --- Data Fetching & Live SSE ---

		async function fetchRuns() {
			const res = await fetch("/api/runs");
			/** @type {{ runs: RunRecord[] }} */
			const data = await res.json();
			state.runs = data.runs || [];
			renderTopBar();
			if (!state.selectedRunId && state.runs[0]) {
				await selectRun(state.runs[0].id);
			} else if (!state.runs.length && !state.detail) {
				renderActiveTab();
			}
		}

		/** @param {string} runId @param {boolean} [isRefresh] */
		async function selectRun(runId, isRefresh = false) {
			const changedRun = state.selectedRunId !== runId;
			state.selectedRunId = runId;
			if (changedRun) {
				state.selectedFamilyId = null;
				state.selectedAgentId = null;
				state.inspectorSubtreeId = null;
				state.inspectorReturnSubtreeId = null;
				state.inspectorMode = "none";
				state.agentDetail = null;
				state.boardScope = "all";
				state.boardActiveThreadId = null;
				state.boardActiveDmKey = null;
				state.boardKind = "all";
				state.boardTopic = "";
				state.boardAuthor = "all";
				state.boardSearch = "";
				state.expandedFeedPosts.clear();
				state.topoStatusFilter = "all";
				state.topoSearch = "";
				state.evTypeFilter = "";
				state.evAgentFilter = "all";
				state.liveEvents = [];
				state.lastEventSeq = 0;
				closeInspector(false);
			}

			const [detailRes, evRes, briefRes] = await Promise.all([
				fetch(`/api/runs/${encodeURIComponent(runId)}`),
				changedRun ? fetch(`/api/runs/${encodeURIComponent(runId)}/events?tail=1&limit=350`) : Promise.resolve(null),
				fetch(`/api/runs/${encodeURIComponent(runId)}/briefs`),
			]);
			if (!detailRes.ok) return;
			/** @type {RunDetail} */
			state.detail = await detailRes.json();

			if (evRes && evRes.ok) {
				/** @type {{ events: RunEvent[] }} */
				const evData = await evRes.json();
				state.liveEvents = evData.events || [];
				const tailEv = state.liveEvents[state.liveEvents.length - 1];
				state.lastEventSeq = tailEv ? tailEv.seq : (state.detail?.telemetry.lastSeq ?? 0);
			}
			if (briefRes.ok) {
				/** @type {{ briefs: CheckpointBrief[] }} */
				const bData = await briefRes.json();
				state.briefs = bData.briefs || [];
			}

			if (changedRun) {
				connectSse(runId, state.lastEventSeq);
			}

			renderAll();
			if (!isRefresh && state.inspectorMode === "agent" && state.selectedAgentId) {
				void loadAgentDetail(state.selectedAgentId);
			}
		}

		/** @param {string} runId @param {number} afterSeq */
		function connectSse(runId, afterSeq) {
			if (state.eventSource) {
				state.eventSource.close();
				state.eventSource = null;
			}
			state.sseConnected = false;
			updateSseBadge();
			const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream?afterSeq=${afterSeq}`);
			state.eventSource = es;

			es.onopen = () => {
				state.sseConnected = true;
				updateSseBadge();
			};
			es.onerror = () => {
				state.sseConnected = false;
				updateSseBadge();
			};
			es.onmessage = (msg) => {
				if (state.ssePaused) return;
				try {
					/** @type {RunEvent} */
					const ev = JSON.parse(msg.data);
					if (ev.seq > state.lastEventSeq) {
						state.lastEventSeq = ev.seq;
						state.liveEvents.push(ev);
						if (state.liveEvents.length > 600) {
							state.liveEvents.splice(0, state.liveEvents.length - 600);
						}
						updateSseBadge();
						scheduleSoftRefresh();
						if (state.activeTab === "telemetry" && state.telemetrySubtab === "stream") {
							renderActiveTab();
						}
					}
				} catch {
					// Ignore malformed SSE payload
				}
			};
		}

		function scheduleSoftRefresh() {
			if (state.refreshTimer !== null) return;
			state.refreshTimer = window.setTimeout(() => {
				state.refreshTimer = null;
				if (state.selectedRunId) {
					void selectRun(state.selectedRunId, true);
					if (state.inspectorMode === "agent" && state.selectedAgentId) {
						void loadAgentDetail(state.selectedAgentId);
					}
				}
			}, 1200);
		}

		function updateSseBadge() {
			const dot = document.getElementById("sse-dot");
			const label = document.getElementById("sse-label");
			if (!dot || !label) return;
			if (!state.selectedRunId) {
				dot.className = "sse-dot";
				label.textContent = "idle";
				return;
			}
			if (state.ssePaused) {
				dot.className = "sse-dot warn";
				label.textContent = `paused · #${state.lastEventSeq}`;
				return;
			}
			if (state.sseConnected) {
				const isRunning = state.detail?.run.status === "running";
				dot.className = isRunning ? "sse-dot live" : "sse-dot";
				label.textContent = `${isRunning ? "live" : "synced"} · #${state.lastEventSeq}`;
			} else {
				dot.className = "sse-dot warn";
				label.textContent = `reconnecting · #${state.lastEventSeq}`;
			}
		}

		/** @param {string} agentId @param {string | null} [fromSubtreeId] */
		async function openAgentInspector(agentId, fromSubtreeId = null) {
			if (!state.selectedRunId) return;
			state.inspectorMode = "agent";
			state.selectedAgentId = agentId;
			state.inspectorReturnSubtreeId = fromSubtreeId;
			const drawer = document.getElementById("inspector");
			if (drawer) drawer.classList.add("open");
			renderInspector();
			await loadAgentDetail(agentId);
			if (state.activeTab === "topology") renderActiveTab();
		}

		/** @param {string} subtreeId */
		function openSubtreeInspector(subtreeId) {
			if (!state.selectedRunId || !state.detail) return;
			state.inspectorMode = "subtree";
			state.inspectorSubtreeId = subtreeId;
			state.inspectorReturnSubtreeId = null;
			state.selectedAgentId = null;
			state.selectedFamilyId = subtreeId;
			const drawer = document.getElementById("inspector");
			if (drawer) drawer.classList.add("open");
			renderAll();
		}

		/** @param {string} agentId */
		async function loadAgentDetail(agentId) {
			if (!state.selectedRunId) return;
			const res = await fetch(`/api/runs/${encodeURIComponent(state.selectedRunId)}/agents/${encodeURIComponent(agentId)}?limit=250`);
			if (!res.ok) return;
			state.agentDetail = await res.json();
			if (state.inspectorMode === "agent" && state.selectedAgentId === agentId) renderInspector();
		}

		/** @param {boolean} [rerender] */
		function closeInspector(rerender = true) {
			state.inspectorMode = "none";
			state.selectedAgentId = null;
			state.inspectorSubtreeId = null;
			state.inspectorReturnSubtreeId = null;
			state.agentDetail = null;
			const drawer = document.getElementById("inspector");
			if (drawer) drawer.classList.remove("open");
			if (rerender && state.activeTab === "topology") renderActiveTab();
		}

		/** @param {"topology" | "board" | "spend" | "telemetry" | "evals"} tab */
		function switchTab(tab) {
			const changed = state.activeTab !== tab;
			state.activeTab = tab;
			// Always close the right drawer on tab switch so every screen gets full breathing room
			if (changed) closeInspector(false);
			for (const b of document.querySelectorAll(".nav-item[data-tab]")) {
				b.classList.toggle("active", b.getAttribute("data-tab") === tab);
			}
			const vp = document.getElementById("tab-viewport");
			if (vp) {
				vp.classList.toggle("full-bleed", tab === "evals");
				vp.scrollTop = 0;
			}
			renderActiveTab();
		}

		/** @param {Record<string, unknown>} payload */
		async function sendControlCommand(payload) {
			if (!state.selectedRunId) return;
			const res = await fetch(`/api/runs/${encodeURIComponent(state.selectedRunId)}/control`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			if (res.ok) {
				await selectRun(state.selectedRunId, true);
			}
		}

		/**
		 * Toggle a human-researcher reaction on a Swarm Reddit post.
		 * @param {string} postId
		 * @param {"useful" | "confirm" | "dispute"} reaction
		 * @param {boolean} remove
		 */
		async function reactToBoardPost(postId, reaction, remove) {
			if (!state.selectedRunId) return;
			const res = await fetch(`/api/runs/${encodeURIComponent(state.selectedRunId)}/posts/${encodeURIComponent(postId)}/react`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ reaction, remove, actorId: "human-researcher" }),
			});
			if (res.ok) {
				await selectRun(state.selectedRunId, true);
			}
		}

		/**
		 * Publish a human-researcher public post directly to Swarm Reddit.
		 * @param {{ channel: string; kind: string; body: string; topic?: string; subtreeId?: string }} payload
		 */
		async function createResearcherBoardPost(payload) {
			if (!state.selectedRunId) return;
			const res = await fetch(`/api/runs/${encodeURIComponent(state.selectedRunId)}/posts`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			if (res.ok) {
				await selectRun(state.selectedRunId, true);
			}
		}

		// --- Topbar, Left Nav Counts & Compact Vitals ---

		function renderAll() {
			renderTopBar();
			renderSidebarVitals();
			renderTabCounts();
			const vp = document.getElementById("tab-viewport");
			if (vp) vp.classList.toggle("full-bleed", state.activeTab === "evals");
			renderActiveTab();
			if (state.inspectorMode !== "none") renderInspector();
			updateSseBadge();
		}

		function renderTopBar() {
			const slotEl = document.getElementById("top-run-slot");
			const statusEl = document.getElementById("top-run-status");
			const btnPause = document.getElementById("btn-pause-resume");
			const btnSteer = document.getElementById("btn-steer-toggle");
			const btnCoalesce = document.getElementById("btn-coalesce");
			const d = state.detail;

			if (slotEl) {
				if (state.runs.length > 1) {
					slotEl.classList.remove("muted");
					slotEl.innerHTML = `
						<select id="top-run-select" class="select" aria-label="Select run" style="font-weight:500;max-width:360px;">
							${state.runs
								.map(
									(r) =>
										`<option value="${esc(r.id)}" ${r.id === state.selectedRunId ? "selected" : ""}>${esc(r.goal?.title || r.id)} (${esc(r.status)})</option>`,
								)
								.join("")}
						</select>
					`;
					const sel = /** @type {HTMLSelectElement | null} */ (document.getElementById("top-run-select"));
					sel?.addEventListener("change", () => {
						if (sel.value) void selectRun(sel.value);
					});
				} else if (d) {
					slotEl.textContent = d.run.goal.title || d.run.id;
					slotEl.classList.remove("muted");
				} else {
					slotEl.textContent = "No runs in store";
					slotEl.classList.add("muted");
				}
			}

			if (!d) {
				if (statusEl) statusEl.innerHTML = "";
				if (btnPause) btnPause.style.display = "none";
				if (btnSteer) btnSteer.style.display = "none";
				if (btnCoalesce) btnCoalesce.style.display = "none";
				return;
			}
			if (statusEl) {
				const ctl = d.controlState && d.controlState !== "running" ? ` ${statusBadge(d.controlState)}` : "";
				statusEl.innerHTML = `${statusBadge(d.run.status)} <span class="st st-neutral">${esc(d.run.topology)}</span>${ctl}`;
			}
			const live = d.run.status === "running" || d.run.status === "closing";
			if (btnPause) {
				btnPause.style.display = live ? "inline-flex" : "none";
				btnPause.textContent = d.controlState === "paused" ? "Resume" : "Pause";
			}
			if (btnSteer) btnSteer.style.display = live ? "inline-flex" : "none";
			if (btnCoalesce) btnCoalesce.style.display = live ? "inline-flex" : "none";
		}

		function renderSidebarVitals() {
			const el = document.getElementById("sidebar-vitals");
			const d = state.detail;
			if (!el) return;
			if (!d) {
				el.innerHTML = "";
				return;
			}
			const t = d.telemetry;
			const sb = t.spendBreakdown;
			const running = d.agents.filter((a) => a.status === "running").length;
			const bestFinding = d.findings.find((f) => f.id === d.run.nominatedFindingId) ||
				[...d.findings].sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity))[0];
			const bestScore = bestFinding?.score ?? bestFinding?.submissions?.at(-1)?.score;

			el.innerHTML = `
				<div class="vital-row"><span class="vital-k">Agents</span><span class="vital-v">${running} live / ${d.agents.length}</span></div>
				<div class="vital-row"><span class="vital-k">Swarm Tok</span><span class="vital-v">${fmtTokens(sb.grandTotalTokens)}</span></div>
				<div class="vital-row"><span class="vital-k">USD</span><span class="vital-v">${fmtUsd(sb.grandTotalUsd)}</span></div>
				<div class="vital-row"><span class="vital-k">Jev</span><span class="vital-v">${t.jev.calls} · ${fmtTokens(t.jev.inputTokens)}</span></div>
				<div class="vital-row"><span class="vital-k">Aux Spend</span><span class="vital-v">${fmtTokens(sb.extracurricularTokens)}</span></div>
				${typeof bestScore === "number" ? `<div class="vital-row"><span class="vital-k">Best</span><span class="vital-v">${bestScore.toFixed(2)}</span></div>` : ""}
			`;
		}

		function renderTabCounts() {
			const d = state.detail;
			const set = (/** @type {string} */ id, /** @type {string} */ txt) => {
				const el = document.getElementById(id);
				if (el) el.textContent = txt;
			};
			if (!d) {
				set("tc-topology", "");
				set("tc-board", "");
				set("tc-spend", "");
				set("tc-telemetry", "");
				return;
			}
			set("tc-topology", String(d.agents.length));
			const rStats = d.telemetry.redditStats;
			if (rStats) {
				set("tc-board", rStats.dmCount > 0 ? `${rStats.publicPosts} · ${rStats.dmCount} DM` : String(rStats.publicPosts));
			} else {
				set("tc-board", String(d.posts.length + (d.dms ? d.dms.length : 0)));
			}
			set("tc-spend", fmtTokens(d.telemetry.spendBreakdown.grandTotalTokens));
			set("tc-telemetry", String(d.telemetry.totalEvents));
		}

		function renderActiveTab() {
			const vp = document.getElementById("tab-viewport");
			if (!vp) return;
			if (state.activeTab === "evals") {
				renderEvalsTab(vp);
				return;
			}
			if (!state.detail) {
				vp.innerHTML = `<div class="empty-state">No run recorded in this store yet. Launch a run or pass <code>--db &lt;trace.db&gt;</code>.</div>`;
				return;
			}
			switch (state.activeTab) {
				case "topology":
					renderTopologyTab(vp, state.detail);
					break;
				case "board":
					renderBoardTab(vp, state.detail);
					break;
				case "spend":
					renderSpendTab(vp, state.detail);
					break;
				case "telemetry":
					renderTelemetryTab(vp, state.detail);
					break;
			}
		}

		// =========================================================================
		// TAB 1: SWARM TOPOLOGY GRAPH & AGENT ROSTER
		// =========================================================================

		/** @param {string} status */
		function nodeStatusColors(status) {
			switch (status) {
				case "running": return { fill: "#e3f0ea", stroke: "#1f6b4a", ink: "#144931" };
				case "done": return { fill: "#edf3ef", stroke: "#345c47", ink: "#244232" };
				case "parked":
				case "pending": return { fill: "#f6ecd8", stroke: "#945d0e", ink: "#6c4308" };
				case "stalled":
				case "failed":
				case "stopped": return { fill: "#f7e4e4", stroke: "#a42828", ink: "#7c1d1d" };
				default: return { fill: "#eeeadf", stroke: "#7a7467", ink: "#1a1916" };
			}
		}

		/** @param {string} role */
		function roleGlyph(role) {
			switch (role) {
				case "root": return "R";
				case "planner": return "P";
				case "explorer": return "E";
				case "worker":
				case "leaf": return "W";
				case "integrator": return "I";
				case "reviewer": return "V";
				default: return role.slice(0, 1).toUpperCase();
			}
		}

		/** @param {string} status @param {string} filter */
		function matchesStatusFilter(status, filter) {
			if (filter === "all") return true;
			if (filter === "running") return status === "running";
			if (filter === "done") return status === "done";
			if (filter === "parked") return status === "parked" || status === "pending";
			if (filter === "failed") return status === "failed" || status === "stopped" || status === "stalled";
			return true;
		}

		/**
		 * @param {HTMLElement} container
		 * @param {RunDetail} detail
		 */
		function renderTopologyTab(container, detail) {
			const agents = detail.agents;
			const t = detail.telemetry;
			const searchQ = state.topoSearch.trim().toLowerCase();

			const countRunning = agents.filter((a) => a.status === "running").length;
			const countDone = agents.filter((a) => a.status === "done").length;
			const countParked = agents.filter((a) => a.status === "parked" || a.status === "pending").length;
			const countFailed = agents.filter((a) => a.status === "failed" || a.status === "stopped" || a.status === "stalled").length;

			/** @type {Map<string, AgentRecord>} */
			const byId = new Map();
			for (const a of agents) byId.set(a.id, a);

			/** @type {Map<string, AgentRecord[]>} */
			const childrenMap = new Map();
			/** @type {AgentRecord[]} */
			const roots = [];
			for (const a of agents) {
				if (a.parentAgentId && byId.has(a.parentAgentId)) {
					const arr = childrenMap.get(a.parentAgentId) || [];
					arr.push(a);
					childrenMap.set(a.parentAgentId, arr);
				} else {
					roots.push(a);
				}
			}

			for (const arr of childrenMap.values()) {
				arr.sort((a, b) => (a.subtreeId || "").localeCompare(b.subtreeId || "") || a.createdAt - b.createdAt);
			}
			roots.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0) || a.createdAt - b.createdAt);

			/** @type {Map<string, { x: number; y: number; depth: number; r: number; hasChildren: boolean; agent: AgentRecord }>} */
			const pos = new Map();
			const X_GAP = 196;
			const Y_GAP = 166;
			let nextLeafX = 0;
			let prevLeafFamily = "";
			const maxAgentTokens = Math.max(1, ...agents.map((a) => t.byAgent[a.id]?.tokens || Number(a.spent?.tokens || 0)));

			/**
			 * @param {AgentRecord} node
			 * @param {number} depth
			 * @param {Set<string>} visited
			 * @returns {number}
			 */
			function layoutSubtree(node, depth, visited) {
				if (visited.has(node.id)) return nextLeafX * X_GAP;
				visited.add(node.id);
				const kids = childrenMap.get(node.id) || [];
				let cx = 0;
				if (kids.length === 0) {
					const fam = node.subtreeId || "";
					if (prevLeafFamily && fam !== prevLeafFamily) nextLeafX += 0.35;
					cx = nextLeafX * X_GAP;
					nextLeafX += 1;
					prevLeafFamily = fam;
				} else {
					const xs = kids.map((k) => layoutSubtree(k, depth + 1, visited));
					cx = (xs[0] + xs[xs.length - 1]) / 2;
				}
				const tok = t.byAgent[node.id]?.tokens || Number(node.spent?.tokens || 0);
				const ratio = Math.sqrt(Math.max(0, tok) / maxAgentTokens);
				const r = Math.round(18 + ratio * 9);
				pos.set(node.id, { x: cx, y: depth * Y_GAP, depth, r, hasChildren: kids.length > 0, agent: node });
				return cx;
			}

			const visited = new Set();
			for (const root of roots) {
				layoutSubtree(root, 0, visited);
				nextLeafX += 0.5;
			}
			for (const a of agents) {
				if (!visited.has(a.id)) layoutSubtree(a, a.depth ?? 0, visited);
			}

			let minX = Infinity;
			let maxX = -Infinity;
			let minY = Infinity;
			let maxY = -Infinity;
			for (const p of pos.values()) {
				minX = Math.min(minX, p.x - 90);
				maxX = Math.max(maxX, p.x + 90);
				minY = Math.min(minY, p.y - (p.hasChildren ? 68 : 48));
				maxY = Math.max(maxY, p.y + (p.hasChildren ? 48 : 68));
			}

			// Clickable Subtree / Family background containers
			/** @type {string[]} */
			const familyBoxesSvg = [];
			for (const fam of t.families) {
				if (fam.id === "root" || fam.agentIds.length === 0) continue;
				let fx1 = Infinity;
				let fx2 = -Infinity;
				let fy1 = Infinity;
				let fy2 = -Infinity;
				for (const aid of fam.agentIds) {
					const p = pos.get(aid);
					if (!p) continue;
					fx1 = Math.min(fx1, p.x - 82);
					fx2 = Math.max(fx2, p.x + 82);
					fy1 = Math.min(fy1, p.y - (p.hasChildren ? 76 : 60));
					fy2 = Math.max(fy2, p.y + (p.hasChildren ? 52 : 70));
				}
				if (!Number.isFinite(fx1)) continue;
				const scoreTxt = fam.bestScore !== null ? ` · ${fam.bestScore.toFixed(2)}` : "";
				const tokTxt = fam.tokens > 0 ? ` · ${fmtTokens(fam.tokens)}` : "";
				const maxNameChars = fam.agentIds.length === 1 ? 15 : 22;
				const shortName = fam.name.length > maxNameChars ? `${fam.name.slice(0, maxNameChars - 1)}…` : fam.name;
				const boxTitle = `${shortName}${scoreTxt}${tokTxt}`;
				const minLabelW = Math.ceil(boxTitle.length * 6.5 + 24);
				if (fx2 - fx1 < minLabelW) {
					const extra = (minLabelW - (fx2 - fx1)) / 2;
					fx1 -= extra;
					fx2 += extra;
				}
				minX = Math.min(minX, fx1 - 24);
				maxX = Math.max(maxX, fx2 + 24);
				minY = Math.min(minY, fy1 - 20);
				maxY = Math.max(maxY, fy2 + 20);

				const isSel = state.selectedFamilyId === fam.id || (state.inspectorMode === "subtree" && state.inspectorSubtreeId === fam.id);
				const isDim = state.selectedFamilyId !== null && !isSel;
				const stroke = isSel ? "#1d4e78" : fam.status === "pruned" ? "#d5c7c7" : "#cfc7b5";
				const fill = isSel ? "#edf3f8" : fam.status === "pruned" ? "#f5efef" : "#f2efe5";
				familyBoxesSvg.push(`
					<g data-family-box="${esc(fam.id)}" style="cursor:pointer;opacity:${isDim ? 0.36 : 1}">
						<title>Click to inspect subtree ${esc(fam.name)} (${fam.agentIds.length} agents · ${fmtTokens(fam.tokens)} tok)</title>
						<rect x="${fx1}" y="${fy1}" width="${fx2 - fx1}" height="${fy2 - fy1}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="${isSel ? 1.8 : 1}" stroke-dasharray="${fam.status === "pruned" ? "4 3" : ""}" />
						<text x="${fx1 + 10}" y="${fy1 + 16}" fill="${isSel ? "#1d4e78" : "#524e44"}" font-size="10.5" font-weight="600" font-family="IBM Plex Mono, monospace">${esc(boxTitle)}</text>
					</g>
				`);
			}

			// Parent -> Child edges
			/** @type {string[]} */
			const edgesSvg = [];
			for (const a of agents) {
				if (!a.parentAgentId) continue;
				const p1 = pos.get(a.parentAgentId);
				const p2 = pos.get(a.id);
				if (!p1 || !p2) continue;
				const inSelectedFam =
					!state.selectedFamilyId ||
					(a.subtreeId || "root") === state.selectedFamilyId ||
					(byId.get(a.parentAgentId)?.subtreeId || "root") === state.selectedFamilyId;
				const startY = p1.y + p1.r;
				const endY = p2.y - (p2.hasChildren ? p2.r + 32 : p2.r);
				const midY = (startY + endY) / 2;
				edgesSvg.push(
					`<path d="M ${p1.x} ${startY} C ${p1.x} ${midY}, ${p2.x} ${midY}, ${p2.x} ${endY}" fill="none" stroke="${inSelectedFam ? "#9f9786" : "#dfd9ca"}" stroke-width="1.35" />`,
				);
			}

			// Crossover arcs
			/** @type {string[]} */
			const crossoverSvg = [];
			for (const xo of t.crossovers) {
				const fA = detail.findings.find((f) => f.id === xo.parentA);
				const fB = detail.findings.find((f) => f.id === xo.parentB);
				const pA = fA ? pos.get(fA.authorAgentId) : undefined;
				const pB = fB ? pos.get(fB.authorAgentId) : undefined;
				if (pA && pB && pA !== pB) {
					const sYA = pA.y + pA.r + (pA.hasChildren ? 10 : 38);
					const sYB = pB.y + pB.r + (pB.hasChildren ? 10 : 38);
					const mx = (pA.x + pB.x) / 2;
					const my = Math.max(sYA, sYB) + 38;
					maxY = Math.max(maxY, my + 16);
					const xoLabel = `Crossover ${xo.crossoverId}: ${agentHandle(fA?.authorAgentId)} × ${agentHandle(fB?.authorAgentId)}${xo.childScore !== undefined ? ` → ${xo.childScore.toFixed(2)}` : ""}${xo.beatBothParents ? " (beat both parents)" : ""}`;
					crossoverSvg.push(
						`<path d="M ${pA.x} ${sYA} Q ${mx} ${my} ${pB.x} ${sYB}" fill="none" stroke="#6a3d74" stroke-width="1.5" stroke-dasharray="5 3"><title>${esc(xoLabel)}</title></path>`,
					);
				}
			}

			if (!Number.isFinite(minX)) {
				minX = -200;
				maxX = 200;
				minY = -60;
				maxY = 200;
			}
			const padGraph = 30;
			minX -= padGraph;
			maxX += padGraph;
			minY -= padGraph;
			maxY += padGraph;
			const graphW = Math.max(440, maxX - minX);
			const graphH = Math.max(280, maxY - minY);

			if (state.topoInitializedForRun !== detail.run.id) {
				state.topoInitializedForRun = detail.run.id;
				state.topoScale = 1;
				state.topoTx = 0;
				state.topoTy = 0;
			}

			// Circular Agent Nodes
			/** @type {string[]} */
			const nodesSvg = [];
			for (const p of pos.values()) {
				const a = p.agent;
				const sum = t.byAgent[a.id];
				const colors = nodeStatusColors(a.status);
				const isSelected = state.inspectorMode === "agent" && state.selectedAgentId === a.id;
				const isAux = sum?.spendGroup === "extracurricular";
				const famMatch = state.selectedFamilyId === null || (a.subtreeId || "root") === state.selectedFamilyId;
				const statusMatch = matchesStatusFilter(a.status, state.topoStatusFilter);
				const searchMatch = !searchQ || a.handle.toLowerCase().includes(searchQ) || a.role.toLowerCase().includes(searchQ) || a.driverId.toLowerCase().includes(searchQ);
				const auxMatch = !state.topoHighlightAux || isAux;
				const isDim = !(famMatch && statusMatch && searchMatch && auxMatch);

				const hasAccepted = detail.findings.some((f) => f.authorAgentId === a.id && f.status === "accepted");
				const hasErr = (sum?.toolErrors || 0) > 0 || a.status === "failed" || a.status === "stalled";
				const tok = sum?.tokens || Number(a.spent?.tokens || 0);
				const label = a.handle.length > 18 ? `${a.handle.slice(0, 17)}…` : a.handle;
				const subLabel = `${a.driverId}${tok > 0 ? ` · ${fmtTokens(tok)}` : ""}${isAux ? " · aux" : ""}`;
				const nameY = p.hasChildren ? -p.r - 20 : p.r + 15;
				const subY = p.hasChildren ? -p.r - 8 : p.r + 28;
				const tooltip = `${a.handle} (${a.role}, ${a.status}) · ${a.driverId}${a.model ? "/" + a.model : ""} · ${fmtTokens(tok)} tok${sum?.lastTool ? ` · last: ${sum.lastTool}` : ""}`;

				nodesSvg.push(`
					<g class="topo-node" data-open-agent="${esc(a.id)}" transform="translate(${p.x}, ${p.y})" style="opacity:${isDim ? 0.22 : 1}">
						<title>${esc(tooltip)}</title>
						<circle class="node-halo" r="${p.r + 6}" fill="none" stroke="#1d4e78" stroke-width="1.5" stroke-opacity="0.45" />
						${isSelected ? `<circle r="${p.r + 5.5}" fill="none" stroke="#1d4e78" stroke-width="2.2" />` : ""}
						${a.status === "running" ? `<circle class="running-ring" r="${p.r + 3.5}" fill="none" stroke="#1f6b4a" stroke-width="1.6" stroke-dasharray="4 4" />` : ""}
						${isAux && a.status !== "running" ? `<circle r="${p.r + 3}" fill="none" stroke="#945d0e" stroke-width="1.2" stroke-dasharray="2 2" />` : ""}
						<circle r="${p.r}" fill="${colors.fill}" stroke="${colors.stroke}" stroke-width="${isSelected ? 2.2 : 1.7}" />
						<text y="4" text-anchor="middle" fill="${colors.ink}" font-size="11.5" font-weight="600" font-family="IBM Plex Mono, monospace">${esc(roleGlyph(a.role))}</text>
						${hasAccepted ? `<circle cx="${p.r - 2}" cy="${-p.r + 2}" r="4.5" fill="#1f6b4a" stroke="#fbfaf6" stroke-width="1.5" />` : ""}
						${hasErr && !hasAccepted ? `<circle cx="${p.r - 2}" cy="${-p.r + 2}" r="4.5" fill="#a42828" stroke="#fbfaf6" stroke-width="1.5" />` : ""}
						<text y="${nameY}" text-anchor="middle" fill="#1a1916" font-size="11.5" font-weight="500" style="paint-order:stroke;stroke:#fbfaf6;stroke-width:3px;stroke-linejoin:round;">${esc(label)}</text>
						<text y="${subY}" text-anchor="middle" fill="${isAux ? "#945d0e" : "#7a7467"}" font-size="10" font-family="IBM Plex Mono, monospace" style="paint-order:stroke;stroke:#fbfaf6;stroke-width:3px;stroke-linejoin:round;">${esc(subLabel)}</text>
					</g>
				`);
			}

			const activeSubBanner = state.selectedFamilyId
				? `<button class="btn btn-sm btn-active" id="topo-clear-subtree">Subtree: ${esc(familyLabel(state.selectedFamilyId))} ×</button>`
				: "";

			const graphPanel = `
				<div class="panel">
					<div class="panel-head">
						<h2>Swarm Topology · ${esc(detail.run.topology)}</h2>
						<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
							${activeSubBanner}
							<input id="topo-search" class="input" type="search" style="width:165px;padding:3px 7px;" placeholder="Find agent…" value="${esc(state.topoSearch)}" />
							<button class="btn btn-sm ${state.topoHighlightAux ? "btn-active" : ""}" id="topo-toggle-aux">Highlight Aux</button>
							<button class="btn btn-sm" id="topo-zoom-out">−</button>
							<button class="btn btn-sm" id="topo-zoom-reset">Fit</button>
							<button class="btn btn-sm" id="topo-zoom-in">+</button>
						</div>
					</div>
					<div class="topo-toolbar">
						<div class="topo-filter-group">
							<button class="btn btn-sm ${state.topoStatusFilter === "all" ? "btn-active" : ""}" data-topo-status="all">All (${agents.length})</button>
							<button class="btn btn-sm ${state.topoStatusFilter === "running" ? "btn-active" : ""}" data-topo-status="running">Running (${countRunning})</button>
							<button class="btn btn-sm ${state.topoStatusFilter === "done" ? "btn-active" : ""}" data-topo-status="done">Done (${countDone})</button>
							${countParked > 0 ? `<button class="btn btn-sm ${state.topoStatusFilter === "parked" ? "btn-active" : ""}" data-topo-status="parked">Parked (${countParked})</button>` : ""}
							<button class="btn btn-sm ${state.topoStatusFilter === "failed" ? "btn-active" : ""}" data-topo-status="failed">Stopped/Failed (${countFailed})</button>
						</div>
						<div style="display:flex;flex-wrap:wrap;gap:12px;font-size:11.5px;color:var(--ink-2);">
							<span class="legend-item"><span class="swatch" style="background:#1f6b4a;border-radius:50%"></span>running</span>
							<span class="legend-item"><span class="swatch" style="background:#345c47;border-radius:50%"></span>done</span>
							<span class="legend-item"><span class="swatch" style="background:#945d0e;border-radius:50%"></span>parked</span>
							<span class="legend-item"><span class="swatch" style="background:#a42828;border-radius:50%"></span>stopped/failed</span>
							${t.crossovers.length > 0 ? `<span class="legend-item"><span style="display:inline-block;width:16px;border-top:2px dashed #6a3d74;vertical-align:middle;"></span>crossover</span>` : ""}
							<span class="muted">Click any node or subtree box to inspect</span>
						</div>
					</div>
					<div id="topo-canvas-wrap" class="topo-canvas-wrap">
						${
							agents.length === 0
								? `<div class="empty-state">No agents spawned in this run yet.</div>`
								: `<svg id="topo-svg" class="topo-svg" viewBox="${minX} ${minY} ${graphW} ${graphH}" preserveAspectRatio="xMidYMid meet">
										<g id="topo-viewport-g" transform="translate(${state.topoTx}, ${state.topoTy}) scale(${state.topoScale})">
											${familyBoxesSvg.join("")}
											${edgesSvg.join("")}
											${crossoverSvg.join("")}
											${nodesSvg.join("")}
										</g>
									</svg>`
						}
					</div>
				</div>
			`;

			// Roster of all agents
			const rosterAgents = agents
				.filter((a) => {
					if (state.selectedFamilyId && (a.subtreeId || "root") !== state.selectedFamilyId) return false;
					if (!matchesStatusFilter(a.status, state.topoStatusFilter)) return false;
					if (state.topoHighlightAux && t.byAgent[a.id]?.spendGroup !== "extracurricular") return false;
					if (searchQ && !`${a.handle} ${a.role} ${a.driverId}`.toLowerCase().includes(searchQ)) return false;
					return true;
				})
				.sort((a, b) => {
					if (a.status === "running" && b.status !== "running") return -1;
					if (b.status === "running" && a.status !== "running") return 1;
					return b.updatedAt - a.updatedAt;
				});

			const rosterPanel = `
				<div class="panel">
					<div class="panel-head">
						<h2>Agents Roster (${rosterAgents.length} of ${agents.length})</h2>
						<span class="muted" style="font-size:11.5px">Click a row to inspect agent · click a subtree to inspect subtree</span>
					</div>
					<div class="panel-body flush">
						${
							rosterAgents.length === 0
								? `<div class="empty-state" style="padding:14px;">No agents match the current filter.</div>`
								: `<table class="data-table">
									<thead>
										<tr>
											<th>Agent</th>
											<th>Subtree</th>
											<th>Role</th>
											<th>Status</th>
											<th>Current / Last Action</th>
											<th class="r">Turns</th>
											<th class="r">Tokens</th>
											<th class="r">USD</th>
											<th class="r">Exec</th>
										</tr>
									</thead>
									<tbody>
										${rosterAgents
											.map((a) => {
												const sum = t.byAgent[a.id];
												const famId = a.subtreeId || "root";
												const isAux = sum?.spendGroup === "extracurricular";
												const actionText = sum?.lastTool
													? `${sum.lastTool}${sum.lastToolArgs ? ` · ${sum.lastToolArgs.slice(0, 56)}` : ""}`
													: (sum?.lastEventSummary || a.summary || a.statusReason || "—");
												return `<tr class="clickable ${state.inspectorMode === "agent" && state.selectedAgentId === a.id ? "selected" : ""}" data-open-agent="${esc(a.id)}">
													<td class="mono" style="font-weight:600;color:var(--accent)">${esc(a.handle)}</td>
													<td><button class="agent-link" data-open-subtree="${esc(famId)}">${esc(familyLabel(famId))}</button></td>
													<td>
														<span class="mono">${esc(a.role)}</span>
														${isAux ? ` <span class="st st-aux">${esc(spendSubcategoryLabel(sum.spendSubcategory))}</span>` : ""}
													</td>
													<td>${statusBadge(a.status)}</td>
													<td class="mono sec" style="font-size:11.5px;max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(actionText)}">${esc(actionText)}</td>
													<td class="r num">${sum?.turns ?? a.turns}</td>
													<td class="r num" style="font-weight:600">${fmtTokens(sum?.tokens || 0)}</td>
													<td class="r num">${fmtUsd(sum?.usd || 0)}</td>
													<td class="r num">${fmtDuration(sum?.execMs || 0)}</td>
												</tr>`;
											})
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			container.innerHTML = graphPanel + rosterPanel;
			wireTopologyInteractions();
		}

		/** @type {{ active: boolean; startX: number; startY: number; origTx: number; origTy: number }} */
		const topoDrag = { active: false, startX: 0, startY: 0, origTx: 0, origTy: 0 };

		function applyTopoTransform() {
			const g = document.getElementById("topo-viewport-g");
			if (g) g.setAttribute("transform", `translate(${state.topoTx}, ${state.topoTy}) scale(${state.topoScale})`);
		}

		window.addEventListener("mousemove", (e) => {
			if (!topoDrag.active) return;
			state.topoTx = topoDrag.origTx + (e.clientX - topoDrag.startX);
			state.topoTy = topoDrag.origTy + (e.clientY - topoDrag.startY);
			applyTopoTransform();
		});
		window.addEventListener("mouseup", () => {
			if (!topoDrag.active) return;
			topoDrag.active = false;
			document.getElementById("topo-canvas-wrap")?.classList.remove("dragging");
		});

		function wireTopologyInteractions() {
			const wrap = document.getElementById("topo-canvas-wrap");
			document.getElementById("topo-clear-subtree")?.addEventListener("click", () => {
				state.selectedFamilyId = null;
				if (state.inspectorMode === "subtree") closeInspector(false);
				renderActiveTab();
			});
			document.getElementById("topo-zoom-in")?.addEventListener("click", () => {
				state.topoScale = Math.min(3.5, state.topoScale * 1.2);
				applyTopoTransform();
			});
			document.getElementById("topo-zoom-out")?.addEventListener("click", () => {
				state.topoScale = Math.max(0.35, state.topoScale / 1.2);
				applyTopoTransform();
			});
			document.getElementById("topo-zoom-reset")?.addEventListener("click", () => {
				state.topoScale = 1;
				state.topoTx = 0;
				state.topoTy = 0;
				applyTopoTransform();
			});
			document.getElementById("topo-toggle-aux")?.addEventListener("click", () => {
				state.topoHighlightAux = !state.topoHighlightAux;
				renderActiveTab();
			});
			const searchEl = /** @type {HTMLInputElement | null} */ (document.getElementById("topo-search"));
			searchEl?.addEventListener("input", () => {
				state.topoSearch = searchEl.value;
				renderActiveTab();
			});
			for (const btn of document.querySelectorAll("[data-topo-status]")) {
				btn.addEventListener("click", () => {
					const st = btn.getAttribute("data-topo-status");
					if (st === "all" || st === "running" || st === "done" || st === "parked" || st === "failed") {
						state.topoStatusFilter = st;
						renderActiveTab();
					}
				});
			}
			if (wrap) {
				wrap.addEventListener("mousedown", (e) => {
					const target = /** @type {HTMLElement | null} */ (e.target);
					if (target && (target.closest(".topo-node") || target.closest("[data-family-box]"))) return;
					topoDrag.active = true;
					topoDrag.startX = e.clientX;
					topoDrag.startY = e.clientY;
					topoDrag.origTx = state.topoTx;
					topoDrag.origTy = state.topoTy;
					wrap.classList.add("dragging");
				});
				wrap.addEventListener(
					"wheel",
					(e) => {
						e.preventDefault();
						const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
						state.topoScale = Math.min(3.5, Math.max(0.35, state.topoScale * factor));
						applyTopoTransform();
					},
					{ passive: false },
				);
			}
			for (const box of document.querySelectorAll("[data-family-box]")) {
				box.addEventListener("click", (e) => {
					e.stopPropagation();
					const fid = box.getAttribute("data-family-box");
					if (fid) openSubtreeInspector(fid);
				});
			}
		}

		// =========================================================================
		// TAB 2: MESSAGE BOARD (REDDIT/X PUBLIC FEED + DEDICATED DM INBOX)
		// =========================================================================

		/**
		 * @param {HTMLElement} container
		 * @param {RunDetail} detail
		 */
		function renderBoardTab(container, detail) {
			const allPosts = detail.posts;
			const families = detail.telemetry.families;
			const deliveries = detail.telemetry.boardDeliveries || {};
			/** @type {Map<string, BoardPost>} */
			const postById = new Map();
			/** @type {Map<string, BoardPost[]>} */
			const backlinks = new Map();
			/** @type {Map<string, number>} */
			const channelCounts = new Map();
			/** @type {Map<string, FamilyRow>} */
			const familyById = new Map();
			for (const f of families) familyById.set(f.id, f);
			/** @type {Map<string, FindingRecord>} */
			const findingById = new Map();
			for (const f of detail.findings) findingById.set(f.id, f);
			/** @type {Map<string, AgentRecord>} */
			const agentByHandle = new Map();
			for (const a of detail.agents) agentByHandle.set(a.handle.toLowerCase(), a);

			/** @type {BoardPost[]} */
			const publicPosts = [];
			/** @type {BoardPost[]} */
			const dmPosts = (detail.dms || []).map((dm) => ({
				id: dm.id,
				channel: "dm",
				topic: dm.aboutPostId ? `re:${dm.aboutPostId.slice(-8)}` : "dm",
				authorAgentId: dm.fromAgentId,
				authorHandle: dm.fromHandle,
				toAgentIds: dm.toAgentIds,
				isDm: true,
				aboutPostId: dm.aboutPostId,
				readBy: dm.readBy,
				body: dm.body,
				artifactIds: dm.artifactIds,
				replyToId: dm.replyToId,
				threadId: dm.threadId,
				createdAt: dm.createdAt,
			}));
			const steerEvents = detail.telemetry.steers || [];

			for (const p of allPosts) {
				postById.set(p.id, p);
				if (isDmPost(p)) {
					if (!dmPosts.some((d) => d.id === p.id)) dmPosts.push(p);
				} else {
					publicPosts.push(p);
					const ch = postChannelName(p);
					channelCounts.set(ch, (channelCounts.get(ch) || 0) + 1);
				}
				if (p.references) {
					for (const ref of p.references) {
						const arr = backlinks.get(ref.postId) || [];
						arr.push(p);
						backlinks.set(ref.postId, arr);
					}
				}
				if (p.quotedPostId) {
					const arr = backlinks.get(p.quotedPostId) || [];
					if (!arr.some((x) => x.id === p.id)) arr.push(p);
					backlinks.set(p.quotedPostId, arr);
				}
			}

			/**
			 * Humanize fam-... IDs, fnd-... IDs, and @handle mentions inside safely rendered text
			 * @param {string} raw
			 */
			function renderRichBoardText(raw) {
				let html = renderLightMarkdown(raw);
				// Replace known family IDs (e.g. fam-mx76...) with clickable r/<family-name>
				html = html.replace(/\bfam-[a-z0-9-]+\b/gi, (match) => {
					const fam = familyById.get(match);
					if (!fam) return match;
					return `<button class="r-mention" data-board-scope="subtree:${esc(fam.id)}" title="${esc(match)}">r/${esc(fam.name)}</button>`;
				});
				// Replace known finding IDs (e.g. fnd-...) with compact score/status chips
				html = html.replace(/\bfnd-[a-z0-9-]+\b/gi, (match) => {
					const fnd = findingById.get(match);
					if (!fnd) return match;
					const shortId = `fnd-${match.split("-").at(-1) || match.slice(-4)}`;
					const sc = typeof fnd.score === "number" ? ` ${fnd.score.toFixed(2)}` : "";
					return `<span class="st st-${esc(fnd.status)}" title="${esc(match)}: ${esc(fnd.claim)}">${esc(shortId)}${esc(sc)}</span>`;
				});
				// Highlight @mentions matching known agent handles
				html = html.replace(/(^|[\s(])@([a-zA-Z0-9._-]{2,64})\b/g, (full, pre, handle) => {
					const ag = agentByHandle.get(String(handle).toLowerCase());
					if (!ag) return `${pre}<span class="mono" style="color:var(--accent)">@${handle}</span>`;
					return `${pre}<button class="r-mention" data-open-agent="${esc(ag.id)}">@${esc(ag.handle)}</button>`;
				});
				return html;
			}

			/**
			 * Humanize a plain title string without duplicating raw fam-... IDs
			 * @param {string} raw
			 */
			function humanizePlainTitle(raw) {
				return raw.replace(/\bfam-[a-z0-9-]+\b/gi, (match) => {
					const fam = familyById.get(match);
					return fam ? `r/${fam.name}` : match;
				});
			}

			/**
			 * Deduplicate title vs body when summary is just a prefix/copy of body
			 * @param {BoardPost} p
			 * @returns {{ title: string | null; body: string }}
			 */
			function splitTitleAndBody(p) {
				const rawTitle = (p.summary || "").trim();
				const rawBody = (p.body || "").trim();
				if (!rawTitle) return { title: null, body: rawBody };
				if (!rawBody) return { title: rawTitle, body: "" };
				const normT = rawTitle.replace(/\s+/g, " ");
				const normB = rawBody.replace(/\s+/g, " ");
				// If body is identical to or starts with summary (from deriveSummary), don't repeat it!
				if (normB === normT || normB.startsWith(normT)) {
					return { title: null, body: rawBody };
				}
				// Check common "[fam-... -> all] ..." prefix where body repeats the suffix
				const bracketStripped = normT.replace(/^\[[^\]]+\]\s*/, "");
				if (bracketStripped.length > 24 && normB.startsWith(bracketStripped)) {
					const prefixMatch = /^\[[^\]]+\]/.exec(rawTitle);
					const cleanHeader = prefixMatch ? humanizePlainTitle(prefixMatch[0]) : null;
					return { title: cleanHeader, body: rawBody };
				}
				return { title: rawTitle, body: rawBody };
			}

			/** @param {BoardPost} p */
			function isPinnedPost(p) {
				if (p.outdated || p.supersededBy) return false;
				if (p.kind === "bound_estimate") return true;
				if (p.labels?.["os:promoted"] === "true" || p.labels?.["verified"] === "true") return true;
				return false;
			}

			/** @param {BoardPost} p */
			function renderDeliveryBadge(p) {
				const recs = deliveries[p.id] || [];
				if (!recs.length) return "";
				const tip = recs
					.map((r) => `${agentHandle(r.recipientAgentId)} (${r.via} · ${fmtRelOffset(r.ts)})`)
					.join("\n");
				return `<span class="num muted" title="${esc(tip)}">Delivered to ${recs.length}</span>`;
			}

			/** @param {BoardPost} p */
			function renderAttachments(p) {
				/** @type {FindingRecord[]} */
				const mentionedFindings = [];
				const seenFnd = new Set();
				const fndMatches = `${p.summary || ""} ${p.body || ""}`.match(/\bfnd-[a-z0-9-]+\b/gi) || [];
				for (const fid of fndMatches) {
					if (seenFnd.has(fid)) continue;
					const fnd = findingById.get(fid);
					if (fnd) {
						seenFnd.add(fid);
						mentionedFindings.push(fnd);
					}
				}
				const artIds = p.artifactIds || [];
				if (!mentionedFindings.length && !artIds.length) return "";
				return `
					<div class="r-attach-row">
						${mentionedFindings
							.map((f) => {
								const shortId = `fnd-${f.id.split("-").at(-1) || f.id.slice(-4)}`;
								const sc = typeof f.score === "number" ? ` · ${f.score.toFixed(2)}` : "";
								return `<div class="r-attach-card" title="${esc(f.id)}">
									${statusBadge(f.status)}
									<strong class="mono">${esc(shortId)}${esc(sc)}</strong>
									<span class="sec">${esc(f.claim.slice(0, 72))}${f.claim.length > 72 ? "…" : ""}</span>
								</div>`;
							})
							.join("")}
						${artIds
							.map((aid) => `<div class="r-attach-card mono">artifact ${esc(aid.slice(-10))}</div>`)
							.join("")}
					</div>
				`;
			}

			const famChannels = new Set(families.map((f) => f.channel));
			const extraChannels = [...channelCounts.keys()]
				.filter((ch) => ch !== "swarm" && !famChannels.has(ch))
				.sort();

			/** @param {FamilyRow} f */
			function countSubtreePublicPosts(f) {
				return publicPosts.filter((p) => {
					const author = detail.agents.find((a) => a.id === p.authorAgentId);
					const pSub = p.subtreeId || author?.subtreeId || "root";
					return pSub === f.id || postChannelName(p) === f.channel;
				}).length;
			}

			/** @param {FamilyRow} f */
			function countSubtreeDms(f) {
				const famSet = new Set(f.agentIds);
				return dmPosts.filter(
					(p) => famSet.has(p.authorAgentId) || Boolean(p.toAgentIds?.some((id) => famSet.has(id))),
				).length;
			}

			// Build reply trees across ALL posts
			/** @type {Map<string, BoardPost[]>} */
			const allRepliesByParent = new Map();
			for (const p of allPosts) {
				const directParent = p.replyToId || p.parentPostId || (p.threadId && p.threadId !== p.id ? p.threadId : undefined);
				if (directParent && postById.has(directParent)) {
					const arr = allRepliesByParent.get(directParent) || [];
					arr.push(p);
					allRepliesByParent.set(directParent, arr);
				}
			}

			/**
			 * @param {string} postId
			 * @param {Set<string>} [seen]
			 * @returns {number}
			 */
			function countThreadReplies(postId, seen = new Set()) {
				if (seen.has(postId)) return 0;
				seen.add(postId);
				const kids = allRepliesByParent.get(postId) || [];
				let total = kids.length;
				for (const k of kids) total += countThreadReplies(k.id, seen);
				return total;
			}

			/** @param {BoardPost} p */
			function renderQuoteEmbed(p) {
				if (!p.quotedPostId) return "";
				const quoted = postById.get(p.quotedPostId);
				if (!quoted) return "";
				const qSplit = splitTitleAndBody(quoted);
				return `
					<div class="r-crosspost">
						<div class="r-post-meta" style="margin-bottom:4px;">
							<span class="st st-op">crosspost</span>
							<span class="mono">r/${esc(postChannelName(quoted))}</span>
							<span>·</span>
							<span>u/${esc(quoted.authorHandle || agentHandle(quoted.authorAgentId))}</span>
							<span>·</span>
							<span>${esc(fmtRelOffset(quoted.createdAt))}</span>
						</div>
						${qSplit.title ? `<div style="font-weight:600;margin-bottom:3px;">${esc(humanizePlainTitle(qSplit.title))}</div>` : ""}
						<div class="sec">${esc(qSplit.body.slice(0, 220))}${qSplit.body.length > 220 ? "…" : ""}</div>
						<div style="margin-top:5px;">
							<button class="ref-link" data-open-thread="${esc(quoted.id)}">Open original thread</button>
						</div>
					</div>
				`;
			}

			/** @param {BoardPost} p */
			function renderRefsRow(p) {
				const citedBy = backlinks.get(p.id) || [];
				const hasSupersede = Boolean(p.supersededBy);
				if ((!p.references || p.references.length === 0) && citedBy.length === 0 && !hasSupersede) return "";
				return `
					<div class="post-refs">
						${hasSupersede ? `<button class="ref-link" data-open-thread="${esc(p.supersededBy)}">Replaced by newer post →</button>` : ""}
						${(p.references || [])
							.map(
								(r) =>
									`<button class="ref-link" data-open-thread="${esc(r.postId)}" title="${esc(r.reason)}">cites ${esc(r.postId.slice(-8))}${r.reason ? ` · ${esc(r.reason.slice(0, 38))}` : ""}</button>`,
							)
							.join("")}
						${citedBy
							.map(
								(c) =>
									`<button class="ref-link" data-open-thread="${esc(c.id)}">cited by u/${esc(c.authorHandle || agentHandle(c.authorAgentId))}</button>`,
							)
							.join("")}
					</div>
				`;
			}

			/** @param {BoardPost} p */
			function renderLabelChips(p) {
				if (!p.labels) return "";
				return Object.entries(p.labels)
					.filter(([k]) => k !== "os:promoted")
					.map(([k, v]) => {
						if (k === "os:verified" && v === "true") {
							return `<span class="st st-accepted" title="Verified by OS harness">✓ verified</span>`;
						}
						const displayVal = humanizePlainTitle(String(v));
						return `<span class="st st-neutral" title="${esc(k)}=${esc(v)}">${esc(k)}=${esc(displayVal)}</span>`;
					})
					.join(" ");
			}

			/** @param {BoardPost} p */
			function postReactionCounts(p) {
				const r = p.reactions || {};
				const allowCount = (/** @type {string} */ id) => id !== p.authorAgentId || id === "human-researcher";
				return {
					useful: (r.useful || []).filter(allowCount).length,
					confirm: (r.confirm || []).filter(allowCount).length,
					dispute: (r.dispute || []).filter(allowCount).length,
				};
			}

			/** @param {BoardPost} p */
			function renderInteractiveReactions(p) {
				const r = p.reactions || {};
				const rc = postReactionCounts(p);
				/** @type {Array<{ key: "confirm" | "useful" | "dispute"; icon: string; label: string; count: number; actors: string[] }>} */
				const specs = [
					{ key: "confirm", icon: "✓", label: "confirm", count: rc.confirm, actors: r.confirm || [] },
					{ key: "useful", icon: "▲", label: "useful", count: rc.useful, actors: r.useful || [] },
					{ key: "dispute", icon: "⚠", label: "dispute", count: rc.dispute, actors: r.dispute || [] },
				];
				return specs
					.map((s) => {
						const humanActive = s.actors.includes("human-researcher");
						const activeCls = s.count > 0 || humanActive ? ` active-${s.key}` : "";
						const who = s.actors.length
							? `${s.label} by: ${s.actors.map((id) => `@${agentHandle(id)}`).join(", ")}\nClick to ${humanActive ? "remove your" : "add"} reaction`
							: `Click to mark ${s.label}`;
						return `<button class="r-react-pill${activeCls}" data-react-post="${esc(p.id)}" data-react-kind="${s.key}" data-react-active="${humanActive ? "1" : "0"}" title="${esc(who)}">${s.icon} ${s.count > 0 ? s.count : ""}${s.count > 0 ? ` ${s.label}` : s.label}</button>`;
					})
					.join(" ");
			}

			let scopeTitle = "r/all";
			let scopeDesc = "All public swarm channels and subtree boards (DMs, Users, and OS Steers live in their dedicated tabs)";
			/** @type {FamilyRow | null} */
			let scopeFamily = null;
			if (state.boardScope === "swarm") {
				scopeTitle = "r/swarm";
				scopeDesc = "Global swarm channel — verified crossposts, roofline bounds, and shared discoveries";
			} else if (state.boardScope === "__users__") {
				scopeTitle = "Swarm Users";
				scopeDesc = "Live swarm directory — roles, active channels, status, findings, posts, DMs, and steers";
			} else if (state.boardScope === "__dm__") {
				scopeTitle = "Direct Messages";
				scopeDesc = "Private agent-to-agent conversations stored in the dedicated dms collection (separate from public channels and OS steers)";
			} else if (state.boardScope === "__steers__") {
				scopeTitle = "Live OS Steers";
				scopeDesc = "Out-of-band steering injections (human, director, parent, insight fanout) — persisted as agent.steered events, never mixed into the public board or DM inbox";
			} else if (state.boardScope.startsWith("subtree:")) {
				const fid = state.boardScope.slice("subtree:".length);
				scopeFamily = families.find((f) => f.id === fid) || null;
				scopeTitle = scopeFamily ? `r/${scopeFamily.name}` : `r/team-${fid}`;
				scopeDesc = scopeFamily
					? `${scopeFamily.channel}${scopeFamily.hypothesis ? ` — ${scopeFamily.hypothesis}` : ""}`
					: `Subtree ${fid}`;
			} else if (state.boardScope.startsWith("chan:")) {
				const ch = state.boardScope.slice("chan:".length);
				scopeTitle = `r/${ch}`;
				scopeDesc = `Channel #${ch}`;
			}

			// Scope dropdown options & quick chips (r/all = public channels only, Users / DMs / Steers separated!)
			const scopeOptionsHtml = `
				<option value="all" ${state.boardScope === "all" ? "selected" : ""}>r/all (Public channels · ${publicPosts.length})</option>
				<option value="swarm" ${state.boardScope === "swarm" ? "selected" : ""}>r/swarm (Global · ${channelCounts.get("swarm") || 0})</option>
				${families
					.map((f) => {
						const scopeKey = `subtree:${f.id}`;
						return `<option value="${esc(scopeKey)}" ${state.boardScope === scopeKey ? "selected" : ""}>Subtree: r/${esc(f.name)} (${countSubtreePublicPosts(f)})</option>`;
					})
					.join("")}
				${extraChannels
					.map((ch) => `<option value="chan:${esc(ch)}" ${state.boardScope === `chan:${ch}` ? "selected" : ""}>r/${esc(ch)} (${channelCounts.get(ch) || 0})</option>`)
					.join("")}
				<option value="__users__" ${state.boardScope === "__users__" ? "selected" : ""}>Swarm Users (${detail.agents.length})</option>
				<option value="__dm__" ${state.boardScope === "__dm__" ? "selected" : ""}>Direct Messages Inbox (${dmPosts.length})</option>
				<option value="__steers__" ${state.boardScope === "__steers__" ? "selected" : ""}>Live OS Steers (${steerEvents.length})</option>
			`;

			const quickScopesHtml = `
				<div class="scope-strip">
					<button class="chan-btn ${state.boardScope === "all" ? "active" : ""}" data-board-scope="all">r/all (${publicPosts.length})</button>
					<button class="chan-btn ${state.boardScope === "swarm" ? "active" : ""}" data-board-scope="swarm">r/swarm (${channelCounts.get("swarm") || 0})</button>
					${families
						.map((f) => {
							const sk = `subtree:${f.id}`;
							return `<button class="chan-btn ${state.boardScope === sk ? "active" : ""}" data-board-scope="${esc(sk)}">r/${esc(f.name)} (${countSubtreePublicPosts(f)})</button>`;
						})
						.join("")}
					<div style="margin-left:auto;display:flex;gap:5px;flex-wrap:wrap;">
						<button class="chan-btn ${state.boardScope === "__users__" ? "active" : ""}" data-board-scope="__users__">Users (${detail.agents.length})</button>
						<button class="chan-btn ${state.boardScope === "__dm__" ? "active" : ""}" data-board-scope="__dm__">DMs (${dmPosts.length})</button>
						<button class="chan-btn ${state.boardScope === "__steers__" ? "active" : ""}" data-board-scope="__steers__">Steers (${steerEvents.length})</button>
					</div>
				</div>
			`;

			// Live human composer (shown when run is active): public board post OR out-of-band live OS steer
			const isLiveRun = detail.run.status === "running" || detail.run.status === "closing";
			const composerHtml = isLiveRun
				? `
					<div class="board-composer">
						<input id="board-compose-text" class="input" style="flex:1;min-width:220px;" type="text" placeholder="Post a note to Swarm Reddit or send a live OS steer…" />
						<select id="board-compose-target" class="select">
							${scopeFamily ? `<option value="__post:${esc(scopeFamily.channel)}__">Post to r/${esc(scopeFamily.channel)}</option>` : ""}
							<option value="__post:swarm__" ${scopeFamily ? "" : "selected"}>Post to r/swarm</option>
							<option value="__steer_all__">Live Steer: all active</option>
							${detail.agents
								.filter((a) => a.status === "running")
								.map((a) => `<option value="__steer:${esc(a.id)}__">Live Steer: @${esc(a.handle)}</option>`)
								.join("")}
						</select>
						<select id="board-compose-kind" class="select" aria-label="Post flair">
							<option value="update">flair: update</option>
							<option value="discovery">flair: discovery</option>
							<option value="hypothesis">flair: hypothesis</option>
							<option value="blocker">flair: blocker</option>
							<option value="question">flair: question</option>
							<option value="dead_end">flair: dead_end</option>
							<option value="bound_estimate">flair: bound_estimate</option>
							<option value="counterexample">flair: counterexample</option>
						</select>
						<button id="btn-board-compose-send" class="btn btn-primary btn-sm">Send</button>
					</div>
				`
				: "";

			const activeThread = state.boardActiveThreadId ? postById.get(state.boardActiveThreadId) : null;
			let mainContentHtml = "";

			if (activeThread) {
				// --- REDDIT THREAD DETAIL VIEW ---
				const rootAuthorId = activeThread.authorAgentId;
				const totalReplies = countThreadReplies(activeThread.id);
				const citedByCount = (backlinks.get(activeThread.id) || []).length;
				const rootSplit = splitTitleAndBody(activeThread);

				/**
				 * @param {BoardPost} comment
				 * @param {number} depth
				 * @param {Set<string>} visitedComments
				 * @returns {string}
				 */
				function renderCommentNode(comment, depth, visitedComments) {
					if (visitedComments.has(comment.id)) return "";
					visitedComments.add(comment.id);
					const kids = (allRepliesByParent.get(comment.id) || []).sort((a, b) => a.createdAt - b.createdAt);
					const collapsed = state.collapsedComments.has(comment.id);
					const isOp = comment.authorAgentId === rootAuthorId;
					const authorRec = detail.agents.find((a) => a.id === comment.authorAgentId);
					const descCount = countThreadReplies(comment.id);
					const cSplit = splitTitleAndBody(comment);

					return `
						<div id="post-${esc(comment.id)}" class="r-comment">
							<div class="r-comment-head">
								<button class="r-collapse-btn" data-collapse-comment="${esc(comment.id)}" title="${collapsed ? "Expand" : "Collapse"}">${collapsed ? "+" : "−"}</button>
								<button class="agent-link" data-open-agent="${esc(comment.authorAgentId)}">u/${esc(comment.authorHandle || agentHandle(comment.authorAgentId))}</button>
								${isOp ? `<span class="st st-op">OP</span>` : ""}
								${authorRec ? `<span class="st st-neutral">${esc(authorRec.role)}</span>` : ""}
								${comment.kind ? `<span class="st st-kind-${esc(comment.kind)}">${esc(comment.kind)}</span>` : ""}
								${comment.editedAt ? `<span class="muted">(edited)</span>` : ""}
								${comment.outdated ? `<span class="st st-failed">outdated</span>` : ""}
								<span class="num">${esc(fmtRelOffset(comment.createdAt))} · ${esc(fmtTime(comment.createdAt))}</span>
								${renderDeliveryBadge(comment)}
								${collapsed ? `<span class="mono muted">[collapsed · ${descCount} repl${descCount === 1 ? "y" : "ies"}]</span>` : ""}
							</div>
							${
								collapsed
									? ""
									: `<div class="r-comment-body">
											${cSplit.title ? `<div style="font-weight:600;margin-bottom:4px;">${esc(humanizePlainTitle(cSplit.title))}</div>` : ""}
											${renderQuoteEmbed(comment)}
											<div>${renderRichBoardText(cSplit.body)}</div>
											${renderAttachments(comment)}
											${renderRefsRow(comment)}
											<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;">${renderInteractiveReactions(comment)}</div>
										</div>
										${
											kids.length > 0
												? `<div class="r-comment-children">${kids.map((k) => renderCommentNode(k, depth + 1, visitedComments)).join("")}</div>`
												: ""
										}`
							}
						</div>
					`;
				}

				const rootKids = (allRepliesByParent.get(activeThread.id) || []).sort((a, b) => a.createdAt - b.createdAt);
				const rootAuthorRec = detail.agents.find((a) => a.id === activeThread.authorAgentId);
				const labelsHtml = renderLabelChips(activeThread);

				mainContentHtml = `
					<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;gap:8px;">
						<button id="btn-board-back" class="btn btn-sm">← Back to ${esc(scopeTitle)}</button>
						<span class="num muted" style="font-size:12px;">${totalReplies} repl${totalReplies === 1 ? "y" : "ies"} · ${citedByCount} quote/citation${citedByCount === 1 ? "" : "s"}</span>
					</div>
					<article class="r-post ${activeThread.outdated ? "is-outdated" : ""} ${isPinnedPost(activeThread) ? "is-pinned" : ""}">
						<div class="r-post-body">
							<div class="r-post-meta">
								${isPinnedPost(activeThread) ? `<span class="st st-accepted">pinned</span>` : ""}
								<button class="r-sub-link" data-board-scope="${isDmPost(activeThread) ? "__dm__" : `chan:${esc(postChannelName(activeThread))}`}">r/${esc(postChannelName(activeThread))}</button>
								<span>·</span>
								<span>Posted by <button class="agent-link" data-open-agent="${esc(activeThread.authorAgentId)}">u/${esc(activeThread.authorHandle || agentHandle(activeThread.authorAgentId))}</button></span>
								${rootAuthorRec ? `<span class="st st-neutral">${esc(rootAuthorRec.role)}</span>` : ""}
								<span>·</span>
								<span class="num">${esc(fmtRelOffset(activeThread.createdAt))} (${esc(fmtTime(activeThread.createdAt))})</span>
								${activeThread.editedAt ? `<span class="muted">(edited)</span>` : ""}
								${activeThread.topic ? `<button class="r-topic-pill" data-board-topic="${esc(activeThread.topic)}">#${esc(activeThread.topic)}</button>` : ""}
								${activeThread.kind ? `<span class="st st-kind-${esc(activeThread.kind)}">${esc(activeThread.kind)}</span>` : ""}
								${activeThread.outdated ? `<span class="st st-failed">outdated${activeThread.outdatedReason ? `: ${esc(activeThread.outdatedReason.slice(0, 48))}` : ""}</span>` : ""}
								${labelsHtml}
							</div>
							${rootSplit.title ? `<h3 style="margin:4px 0 8px;font-size:16px;font-weight:600;color:var(--ink);">${esc(humanizePlainTitle(rootSplit.title))}</h3>` : ""}
							${
								activeThread.toAgentIds?.length
									? `<div class="muted" style="font-size:11.5px;margin-bottom:6px;">To: ${activeThread.toAgentIds.map((id) => agentButton(id)).join(", ")}</div>`
									: ""
							}
							${renderQuoteEmbed(activeThread)}
							<div class="r-post-fulltext">${renderRichBoardText(rootSplit.body)}</div>
							${renderAttachments(activeThread)}
							${renderRefsRow(activeThread)}
							<div class="r-post-actions">
								<span>${totalReplies} repl${totalReplies === 1 ? "y" : "ies"}</span>
								${citedByCount > 0 ? `<span>${citedByCount} quote/citation${citedByCount === 1 ? "" : "s"}</span>` : ""}
								${renderInteractiveReactions(activeThread)}
								${renderDeliveryBadge(activeThread)}
								<span class="mono muted" style="margin-left:auto;" title="${esc(activeThread.id)}">${esc(activeThread.id.slice(-8))}</span>
							</div>
						</div>
					</article>
					<div class="r-comments-wrap">
						<div style="font-weight:600;font-size:12.5px;margin-bottom:10px;padding-bottom:6px;border-bottom:1px solid var(--hairline);">
							Thread Replies (${totalReplies})
						</div>
						${
							rootKids.length === 0
								? `<div class="muted" style="font-size:12px;">No replies in this thread yet.</div>`
								: rootKids.map((k) => renderCommentNode(k, 0, new Set([activeThread.id]))).join("")
						}
					</div>
				`;
			} else if (state.boardScope === "__users__") {
				// --- SWARM USERS DIRECTORY VIEW ---
				const searchQ = state.boardSearch.trim().toLowerCase();
				const filteredUsers = detail.agents.filter((a) => {
					if (state.boardAuthor !== "all" && a.id !== state.boardAuthor) return false;
					if (searchQ) {
						const hay = `${a.handle} ${a.role} ${a.driverId} ${a.model || ""} ${a.boardChannel || ""} ${a.subtreeId || ""} ${a.status}`.toLowerCase();
						if (!hay.includes(searchQ)) return false;
					}
					return true;
				});

				/** @type {Map<string, AgentRecord[]>} */
				const byGroup = new Map();
				for (const a of filteredUsers) {
					const gk = a.subtreeId || "root";
					const list = byGroup.get(gk) || [];
					list.push(a);
					byGroup.set(gk, list);
				}
				const groupKeys = [...byGroup.keys()].sort((a, b) => {
					if (a === "root") return -1;
					if (b === "root") return 1;
					return familyLabel(a).localeCompare(familyLabel(b));
				});

				const runningCount = detail.agents.filter((a) => a.status === "running").length;
				const rosterHtml =
					groupKeys.length === 0
						? `<div class="panel"><div class="empty-state">No swarm users match the current filters.</div></div>`
						: groupKeys
								.map((gk) => {
									const members = (byGroup.get(gk) || []).sort((a, b) => {
										const ra = a.status === "running" ? 0 : 1;
										const rb = b.status === "running" ? 0 : 1;
										return ra - rb || a.handle.localeCompare(b.handle);
									});
									const fam = familyById.get(gk);
									const groupHeading = fam ? `r/${fam.name} (${fam.channel})` : gk === "root" ? "Global / Root Swarm (r/swarm)" : gk;
									return `
										<div style="margin-bottom:14px;">
											<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
												<div style="display:flex;align-items:center;gap:8px;">
													<strong class="mono" style="font-size:12.5px;">${esc(groupHeading)}</strong>
													${fam ? statusBadge(fam.status) : ""}
													<span class="num muted" style="font-size:11.5px;">${members.length} agent${members.length === 1 ? "" : "s"}</span>
												</div>
												${fam ? `<button class="ref-link" data-board-scope="subtree:${esc(fam.id)}">Open r/${esc(fam.name)} →</button>` : ""}
											</div>
											<div class="user-roster-grid">
												${members
													.map((a) => {
														const aTel = detail.telemetry.byAgent[a.id];
														const postCnt = publicPosts.filter((p) => p.authorAgentId === a.id).length;
														const dmCnt = dmPosts.filter((d) => d.authorAgentId === a.id || d.toAgentIds?.includes(a.id)).length;
														const steerCnt = steerEvents.filter((s) => s.targetAgentId === a.id || s.fromAgentId === a.id).length;
														const fndCnt = detail.findings.filter((f) => f.authorAgentId === a.id).length;
														const preview = aTel?.lastTool
															? `${aTel.lastTool}${aTel.lastToolArgs ? ` · ${aTel.lastToolArgs.slice(0, 48)}` : ""}`
															: (a.summary || a.statusReason || "—").slice(0, 80);
														return `
															<div class="user-card">
																<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
																	<button class="agent-link" style="font-weight:600;font-size:12.5px;" data-open-agent="${esc(a.id)}">u/${esc(a.handle)}</button>
																	${statusBadge(a.status)}
																</div>
																<div class="mono muted" style="font-size:11px;">
																	${esc(a.role)} · ${esc(a.driverId)}${a.model ? `/${esc(a.model)}` : ""} · r/${esc(a.boardChannel || "swarm")}
																</div>
																<div class="sec" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(preview)}">${esc(preview)}</div>
																<div class="num muted" style="font-size:11px;display:flex;flex-wrap:wrap;gap:8px;">
																	<span>${postCnt} post${postCnt === 1 ? "" : "s"}</span>
																	<span>${dmCnt} DM${dmCnt === 1 ? "" : "s"}</span>
																	<span>${steerCnt} steer${steerCnt === 1 ? "" : "s"}</span>
																	<span>${fndCnt} finding${fndCnt === 1 ? "" : "s"}</span>
																</div>
																<div style="display:flex;gap:6px;margin-top:2px;flex-wrap:wrap;">
																	<button class="ref-link" data-open-agent="${esc(a.id)}">Inspect</button>
																	<button class="ref-link" data-jump-agent-posts="${esc(a.id)}">Posts (${postCnt})</button>
																	<button class="ref-link" data-jump-dm-user="${esc(a.id)}">DMs (${dmCnt})</button>
																</div>
															</div>
														`;
													})
													.join("")}
											</div>
										</div>
									`;
								})
								.join("");

				mainContentHtml = `
					<div class="subreddit-bar">
						<div class="subreddit-head-row">
							<div style="min-width:0;">
								<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
									<span class="subreddit-title">${esc(scopeTitle)}</span>
									<span class="num muted" style="font-size:12px;">· ${runningCount} live / ${detail.agents.length} total</span>
								</div>
								<div class="sec" style="font-size:12px;margin-top:3px;">${esc(scopeDesc)}</div>
							</div>
							<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
								<select id="board-scope-select" class="select" aria-label="Subtree scope selector">${scopeOptionsHtml}</select>
							</div>
						</div>
						${quickScopesHtml}
					</div>
					${composerHtml}
					<div class="reddit-toolbar">
						<input id="board-search" class="input" type="search" style="flex:1;min-width:180px;" placeholder="Filter users by handle, role, driver, channel, or status…" value="${esc(state.boardSearch)}" />
						<select id="board-author" class="select">
							<option value="all">All users</option>
							${detail.agents
								.map((a) => `<option value="${esc(a.id)}" ${state.boardAuthor === a.id ? "selected" : ""}>u/${esc(a.handle)}</option>`)
								.join("")}
						</select>
					</div>
					${rosterHtml}
				`;
			} else if (state.boardScope === "__steers__") {
				// --- LIVE OS STEERS LOG (OUT-OF-BAND FROM BOARD & DMs) ---
				const searchQ = state.boardSearch.trim().toLowerCase();
				const filteredSteers = [...steerEvents]
					.reverse()
					.filter((s) => {
						if (state.boardAuthor !== "all" && s.targetAgentId !== state.boardAuthor && s.fromAgentId !== state.boardAuthor) return false;
						if (searchQ) {
							const hay = `${s.steerType} ${s.fromHandle || s.fromAgentId} ${s.targetHandle || agentHandle(s.targetAgentId)} ${s.body} ${s.via} ${s.sourcePostId || ""}`.toLowerCase();
							if (!hay.includes(searchQ)) return false;
						}
						return true;
					});

				const steersBodyHtml =
					filteredSteers.length === 0
						? `<div class="panel"><div class="empty-state">No live OS steers recorded${searchQ || state.boardAuthor !== "all" ? " matching current filters" : ""}.</div></div>`
						: filteredSteers
								.map((s) => {
									const sourceExists = Boolean(s.sourcePostId && postById.has(s.sourcePostId));
									return `
										<div class="steer-item">
											<div class="r-post-meta" style="margin-bottom:5px;">
												<span class="st st-aux">${esc(s.steerType)}</span>
												<button class="agent-link" data-open-agent="${esc(s.fromAgentId)}">u/${esc(s.fromHandle || agentHandle(s.fromAgentId))}</button>
												<span>→</span>
												<button class="agent-link" data-open-agent="${esc(s.targetAgentId)}">u/${esc(s.targetHandle || agentHandle(s.targetAgentId))}</button>
												<span class="st st-neutral">${esc(s.via)}</span>
												<span class="num">${esc(fmtRelOffset(s.ts))} · ${esc(fmtTime(s.ts))}</span>
												${
													s.sourcePostId
														? sourceExists
															? `<button class="ref-link" data-open-thread="${esc(s.sourcePostId)}">Open canonical source post (${esc(s.sourcePostId.slice(-8))}) →</button>`
															: `<span class="mono muted">ref ${esc(s.sourcePostId.slice(-8))}</span>`
														: ""
												}
											</div>
											<div style="white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.5;">${renderRichBoardText(s.body)}</div>
										</div>
									`;
								})
								.join("");

				mainContentHtml = `
					<div class="subreddit-bar">
						<div class="subreddit-head-row">
							<div style="min-width:0;">
								<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
									<span class="subreddit-title">${esc(scopeTitle)}</span>
									<span class="num muted" style="font-size:12px;">· ${filteredSteers.length} steer${filteredSteers.length === 1 ? "" : "s"}</span>
								</div>
								<div class="sec" style="font-size:12px;margin-top:3px;">${esc(scopeDesc)}</div>
							</div>
							<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
								<select id="board-scope-select" class="select" aria-label="Subtree scope selector">${scopeOptionsHtml}</select>
							</div>
						</div>
						${quickScopesHtml}
					</div>
					${composerHtml}
					<div class="reddit-toolbar">
						<input id="board-search" class="input" type="search" style="flex:1;min-width:180px;" placeholder="Filter OS steers by type, sender, recipient, or message…" value="${esc(state.boardSearch)}" />
						<select id="board-author" class="select">
							<option value="all">All participants</option>
							${detail.agents
								.map((a) => `<option value="${esc(a.id)}" ${state.boardAuthor === a.id ? "selected" : ""}>u/${esc(a.handle)}</option>`)
								.join("")}
						</select>
					</div>
					${steersBodyHtml}
				`;
			} else if (state.boardScope === "__dm__") {
				// --- DEDICATED DIRECT MESSAGES INBOX VIEW (GROUPED BY PARTICIPANT PAIR) ---
				const searchQ = state.boardSearch.trim().toLowerCase();
				const filteredDms = dmPosts.filter((p) => {
					if (state.boardAuthor !== "all" && p.authorAgentId !== state.boardAuthor && !p.toAgentIds?.includes(state.boardAuthor)) return false;
					if (searchQ) {
						const toHandles = (p.toAgentIds || []).map((id) => agentHandle(id)).join(" ");
						const hay = `${p.topic} ${p.summary} ${p.body} ${p.authorHandle || ""} ${toHandles}`.toLowerCase();
						if (!hay.includes(searchQ)) return false;
					}
					return true;
				});

				/** @type {Map<string, { key: string; participants: string[]; posts: BoardPost[]; lastTs: number }>} */
				const convMap = new Map();
				for (const p of filteredDms) {
					const peers = [p.authorAgentId, ...(p.toAgentIds || [])].filter(Boolean);
					const uniquePeers = [...new Set(peers)].sort();
					const key = uniquePeers.join("::") || p.authorAgentId;
					const existing = convMap.get(key) || { key, participants: uniquePeers, posts: [], lastTs: 0 };
					existing.posts.push(p);
					if (p.createdAt > existing.lastTs) existing.lastTs = p.createdAt;
					convMap.set(key, existing);
				}
				const convs = [...convMap.values()].sort((a, b) => b.lastTs - a.lastTs);
				if (convs.length > 0 && (!state.boardActiveDmKey || !convMap.has(state.boardActiveDmKey))) {
					state.boardActiveDmKey = convs[0].key;
				}
				const activeConv = state.boardActiveDmKey ? convMap.get(state.boardActiveDmKey) || null : null;

				const inboxBodyHtml =
					convs.length === 0
						? `<div class="panel"><div class="empty-state">No direct messages match the current filters.</div></div>`
						: `<div class="dm-layout">
								<div class="dm-thread-list">
									<div class="panel-head" style="border-radius:0;">
										<h2>Conversations (${convs.length})</h2>
									</div>
									${convs
										.map((c) => {
											const label = c.participants.map((id) => agentHandle(id)).join(" ↔ ");
											const latest = c.posts[c.posts.length - 1];
											const preview = latest ? humanizePlainTitle(splitTitleAndBody(latest).body).slice(0, 72) : "";
											return `<button class="dm-thread-item ${c.key === state.boardActiveDmKey ? "active" : ""}" data-dm-key="${esc(c.key)}">
												<div style="display:flex;justify-content:space-between;align-items:baseline;gap:6px;">
													<span class="mono" style="font-weight:600;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(label)}</span>
													<span class="num muted" style="font-size:11px;flex-shrink:0;">${c.posts.length}</span>
												</div>
												<div class="muted" style="font-size:11.5px;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(preview)}</div>
											</button>`;
										})
										.join("")}
								</div>
								<div class="dm-chat-pane">
									${
										activeConv
											? `<div class="panel-head" style="border-radius:0;">
													<h2>${activeConv.participants.map((id) => agentButton(id)).join(" ↔ ")}</h2>
													<span class="num muted">${activeConv.posts.length} message${activeConv.posts.length === 1 ? "" : "s"}</span>
												</div>
												${activeConv.posts
													.sort((a, b) => a.createdAt - b.createdAt)
													.map((m) => {
														const mSplit = splitTitleAndBody(m);
														const readers = (m.readBy || []).filter((id) => id !== m.authorAgentId);
														const aboutExists = Boolean(m.aboutPostId && postById.has(m.aboutPostId));
														return `<div class="dm-msg">
															<div class="r-post-meta" style="margin-bottom:5px;">
																<button class="agent-link" data-open-agent="${esc(m.authorAgentId)}">u/${esc(m.authorHandle || agentHandle(m.authorAgentId))}</button>
																${m.toAgentIds?.length ? `<span>→ ${m.toAgentIds.map((id) => agentButton(id)).join(", ")}</span>` : ""}
																${
																	m.aboutPostId
																		? aboutExists
																			? `<button class="ref-link" data-open-thread="${esc(m.aboutPostId)}">re post ${esc(m.aboutPostId.slice(-8))} →</button>`
																			: `<span class="st st-neutral">re:${esc(m.aboutPostId.slice(-8))}</span>`
																		: m.topic && m.topic !== "dm"
																			? `<span class="st st-neutral">#${esc(m.topic)}</span>`
																			: ""
																}
																<span class="num">${esc(fmtRelOffset(m.createdAt))} · ${esc(fmtTime(m.createdAt))}</span>
																${readers.length > 0 ? `<span class="st st-done" title="Read by: ${esc(readers.map((id) => `@${agentHandle(id)}`).join(", "))}">✓ read (${readers.length})</span>` : ""}
																${renderDeliveryBadge(m)}
															</div>
															${mSplit.title ? `<div style="font-weight:600;margin-bottom:4px;">${esc(humanizePlainTitle(mSplit.title))}</div>` : ""}
															<div style="white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.5;">${renderRichBoardText(mSplit.body)}</div>
															${renderAttachments(m)}
														</div>`;
													})
													.join("")}`
											: `<div class="empty-state">Select a conversation on the left.</div>`
									}
								</div>
							</div>`;

				mainContentHtml = `
					<div class="subreddit-bar">
						<div class="subreddit-head-row">
							<div style="min-width:0;">
								<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
									<span class="subreddit-title">${esc(scopeTitle)}</span>
									<span class="num muted" style="font-size:12px;">· ${convs.length} conversation${convs.length === 1 ? "" : "s"} · ${filteredDms.length} messages</span>
								</div>
								<div class="sec" style="font-size:12px;margin-top:3px;">${esc(scopeDesc)}</div>
							</div>
							<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
								<select id="board-scope-select" class="select" aria-label="Subtree scope selector">${scopeOptionsHtml}</select>
							</div>
						</div>
						${quickScopesHtml}
					</div>
					${composerHtml}
					<div class="reddit-toolbar">
						<input id="board-search" class="input" type="search" style="flex:1;min-width:180px;" placeholder="Search direct messages…" value="${esc(state.boardSearch)}" />
						<select id="board-author" class="select">
							<option value="all">All participants</option>
							${detail.agents
								.map((a) => `<option value="${esc(a.id)}" ${state.boardAuthor === a.id ? "selected" : ""}>u/${esc(a.handle)}</option>`)
								.join("")}
						</select>
					</div>
					${inboxBodyHtml}
				`;
			} else {
				// --- PUBLIC REDDIT / X FEED VIEW (STRICTLY EXCLUDING DMs) ---
				const searchQ = state.boardSearch.trim().toLowerCase();
				/** @param {BoardPost} p */
				function matchesPublicScope(p) {
					if (isDmPost(p)) return false;
					if (state.boardScope === "all") return true;
					if (state.boardScope === "swarm") return postChannelName(p) === "swarm";
					if (state.boardScope.startsWith("subtree:")) {
						const famId = state.boardScope.slice("subtree:".length);
						const fam = families.find((f) => f.id === famId);
						const author = detail.agents.find((a) => a.id === p.authorAgentId);
						const pSub = p.subtreeId || author?.subtreeId || "root";
						if (pSub === famId) return true;
						if (fam && postChannelName(p) === fam.channel) return true;
						return false;
					}
					if (state.boardScope.startsWith("chan:")) {
						return postChannelName(p) === state.boardScope.slice("chan:".length);
					}
					return true;
				}

				const scopedPosts = publicPosts.filter((p) => {
					if (!matchesPublicScope(p)) return false;
					if (!state.boardShowOutdated && (p.outdated || p.supersededBy)) return false;
					if (state.boardKind !== "all" && (p.kind || "update") !== state.boardKind) return false;
					if (state.boardTopic && (p.topic || "").toLowerCase() !== state.boardTopic.toLowerCase()) return false;
					if (state.boardAuthor !== "all" && p.authorAgentId !== state.boardAuthor) return false;
					if (searchQ) {
						const hay = `${p.topic} ${p.summary} ${p.body} ${p.authorHandle || ""} ${postChannelName(p)}`.toLowerCase();
						if (!hay.includes(searchQ)) return false;
					}
					return true;
				});

				const scopedIds = new Set(scopedPosts.map((p) => p.id));
				/** @type {BoardPost[]} */
				const threadRoots = [];
				for (const p of scopedPosts) {
					const directParent = p.replyToId || p.parentPostId || (p.threadId && p.threadId !== p.id ? p.threadId : undefined);
					if (!directParent || !scopedIds.has(directParent)) {
						threadRoots.push(p);
					}
				}

				/** @param {BoardPost} p */
				function postTopScore(p) {
					const rc = postReactionCounts(p);
					const cited = (backlinks.get(p.id) || []).length;
					const replies = countThreadReplies(p.id);
					const verified = p.labels && p.labels["os:verified"] === "true" ? 2 : 0;
					return cited * 2 + rc.confirm * 2 + rc.useful + replies + verified - rc.dispute;
				}

				/** @param {BoardPost} p */
				function postHotScore(p) {
					const top = postTopScore(p);
					const seen = (deliveries[p.id] || []).length;
					const ageHours = Math.max(0, (Date.now() - p.createdAt) / 3_600_000);
					return (Math.max(0, top) + seen * 0.5 + 1) / Math.pow(ageHours + 0.5, 1.3);
				}

				threadRoots.sort((a, b) => {
					const pinDiff = (isPinnedPost(b) ? 1 : 0) - (isPinnedPost(a) ? 1 : 0);
					if (pinDiff !== 0) return pinDiff;
					if (state.boardSort === "new") return b.createdAt - a.createdAt;
					if (state.boardSort === "old") return a.createdAt - b.createdAt;
					if (state.boardSort === "top") {
						const diff = postTopScore(b) - postTopScore(a);
						return diff !== 0 ? diff : b.createdAt - a.createdAt;
					}
					const sDiff = postHotScore(b) - postHotScore(a);
					return sDiff !== 0 ? sDiff : b.createdAt - a.createdAt;
				});

				const subtreeDmHint =
					scopeFamily && threadRoots.length === 0 && countSubtreeDms(scopeFamily) > 0
						? `<div style="margin-top:8px;"><button class="btn btn-sm" data-board-scope="__dm__">View ${countSubtreeDms(scopeFamily)} direct message${countSubtreeDms(scopeFamily) === 1 ? "" : "s"} involving ${esc(scopeFamily.name)} →</button></div>`
						: "";

				const feedCardsHtml =
					threadRoots.length === 0
						? `<div class="panel"><div class="empty-state">No public posts in <strong>${esc(scopeTitle)}</strong> match the current filters.${subtreeDmHint}</div></div>`
						: threadRoots
								.map((p) => {
									const ch = postChannelName(p);
									const replyCount = countThreadReplies(p.id);
									const citedCount = (backlinks.get(p.id) || []).length;
									const authorRec = detail.agents.find((a) => a.id === p.authorAgentId);
									const split = splitTitleAndBody(p);
									const isLong = split.body.length > 340 || split.body.split("\n").length > 5;
									const isExpanded = state.expandedFeedPosts.has(p.id);
									const pinned = isPinnedPost(p);
									const labelsHtml = renderLabelChips(p);
									const reactionsHtml = renderInteractiveReactions(p);
									return `
										<article id="post-${esc(p.id)}" class="r-post ${p.outdated || p.supersededBy ? "is-outdated" : ""} ${pinned ? "is-pinned" : ""}">
											<div class="r-post-body">
												<div class="r-post-meta">
													${pinned ? `<span class="st st-accepted">pinned</span>` : ""}
													<button class="r-sub-link" data-board-scope="${ch === "swarm" ? "swarm" : `chan:${esc(ch)}`}">r/${esc(ch)}</button>
													<span>·</span>
													<span>Posted by <button class="agent-link" data-open-agent="${esc(p.authorAgentId)}">u/${esc(p.authorHandle || agentHandle(p.authorAgentId))}</button></span>
													${authorRec ? `<span class="mono muted">[${esc(authorRec.role)}]</span>` : ""}
													<span>·</span>
													<span class="num">${esc(fmtRelOffset(p.createdAt))}</span>
													${p.editedAt ? `<span class="muted">(edited)</span>` : ""}
													${p.kind ? `<span class="st st-kind-${esc(p.kind)}">${esc(p.kind)}</span>` : ""}
													${p.quotedPostId ? `<span class="st st-op">crosspost</span>` : ""}
													${p.outdated ? `<span class="st st-failed">outdated</span>` : ""}
													${labelsHtml}
												</div>
												${split.title ? `<h3 class="r-post-title" data-open-thread="${esc(p.id)}">${esc(humanizePlainTitle(split.title))}</h3>` : ""}
												${renderQuoteEmbed(p)}
												${split.body ? `<div class="r-post-excerpt ${isExpanded ? "expanded" : ""}">${renderRichBoardText(split.body)}</div>` : ""}
												${renderAttachments(p)}
												${renderRefsRow(p)}
												<div class="r-post-actions">
													<button class="r-action-btn" data-open-thread="${esc(p.id)}">${replyCount} repl${replyCount === 1 ? "y" : "ies"}</button>
													${citedCount > 0 ? `<button class="r-action-btn" data-open-thread="${esc(p.id)}">${citedCount} quote/citation${citedCount === 1 ? "" : "s"}</button>` : ""}
													${reactionsHtml}
													${isLong ? `<button class="r-action-btn" data-toggle-expand="${esc(p.id)}">${isExpanded ? "Show less" : "Expand"}</button>` : ""}
													${p.topic ? `<button class="r-topic-pill ${state.boardTopic === p.topic ? "active" : ""}" data-board-topic="${esc(p.topic)}">#${esc(p.topic)}</button>` : ""}
													${renderDeliveryBadge(p)}
													<span class="mono muted" style="margin-left:auto;" title="${esc(p.id)}">${esc(p.id.slice(-8))}</span>
												</div>
											</div>
										</article>
									`;
								})
								.join("");

				const activeTopicChip = state.boardTopic
					? `<button class="btn btn-sm btn-active" id="btn-clear-topic">#${esc(state.boardTopic)} ×</button>`
					: "";

				mainContentHtml = `
					<div class="subreddit-bar">
						<div class="subreddit-head-row">
							<div style="min-width:0;">
								<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
									<span class="subreddit-title">${esc(scopeTitle)}</span>
									${scopeFamily ? statusBadge(scopeFamily.status) : ""}
									${scopeFamily && scopeFamily.bestScore !== null ? `<span class="num muted">best ${scopeFamily.bestScore.toFixed(3)}</span>` : ""}
									<span class="num muted" style="font-size:12px;">· ${threadRoots.length} thread${threadRoots.length === 1 ? "" : "s"} · ${scopedPosts.length} post${scopedPosts.length === 1 ? "" : "s"}</span>
								</div>
								<div class="sec" style="font-size:12px;margin-top:3px;">${esc(scopeDesc)}</div>
							</div>
							<div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
								<select id="board-scope-select" class="select" aria-label="Subtree scope selector">${scopeOptionsHtml}</select>
								${scopeFamily ? `<button class="btn btn-sm" data-open-subtree="${esc(scopeFamily.id)}">Inspect Subtree</button>` : ""}
							</div>
						</div>
						${quickScopesHtml}
					</div>
					${composerHtml}
					<div class="reddit-toolbar">
						<div class="sort-group">
							<button class="sort-btn ${state.boardSort === "hot" ? "active" : ""}" data-board-sort="hot">Hot</button>
							<button class="sort-btn ${state.boardSort === "new" ? "active" : ""}" data-board-sort="new">New</button>
							<button class="sort-btn ${state.boardSort === "top" ? "active" : ""}" data-board-sort="top">Top Cited</button>
							<button class="sort-btn ${state.boardSort === "old" ? "active" : ""}" data-board-sort="old">Old</button>
						</div>
						${activeTopicChip}
						<input id="board-search" class="input" type="search" style="flex:1;min-width:170px;" placeholder="Search public posts &amp; topics…" value="${esc(state.boardSearch)}" />
						<select id="board-kind" class="select">
							<option value="all" ${state.boardKind === "all" ? "selected" : ""}>All flairs</option>
							<option value="discovery" ${state.boardKind === "discovery" ? "selected" : ""}>discovery</option>
							<option value="hypothesis" ${state.boardKind === "hypothesis" ? "selected" : ""}>hypothesis</option>
							<option value="blocker" ${state.boardKind === "blocker" ? "selected" : ""}>blocker</option>
							<option value="counterexample" ${state.boardKind === "counterexample" ? "selected" : ""}>counterexample</option>
							<option value="dead_end" ${state.boardKind === "dead_end" ? "selected" : ""}>dead_end</option>
							<option value="bound_estimate" ${state.boardKind === "bound_estimate" ? "selected" : ""}>bound_estimate</option>
							<option value="question" ${state.boardKind === "question" ? "selected" : ""}>question</option>
							<option value="update" ${state.boardKind === "update" ? "selected" : ""}>update</option>
						</select>
						<select id="board-author" class="select">
							<option value="all">All authors</option>
							${detail.agents
								.map((a) => `<option value="${esc(a.id)}" ${state.boardAuthor === a.id ? "selected" : ""}>u/${esc(a.handle)}</option>`)
								.join("")}
						</select>
						<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--ink-2);cursor:pointer;">
							<input id="board-outdated" type="checkbox" ${state.boardShowOutdated ? "checked" : ""} /> Outdated
						</label>
					</div>
					${feedCardsHtml}
				`;
			}

			container.innerHTML = `<div class="reddit-container">${mainContentHtml}</div>`;

			/** @param {string} sc */
			const applyBoardScope = (sc) => {
				state.boardScope = sc;
				state.boardActiveThreadId = null;
				renderActiveTab();
			};
			for (const btn of container.querySelectorAll("[data-board-scope]")) {
				btn.addEventListener("click", () => {
					applyBoardScope(btn.getAttribute("data-board-scope") || "all");
				});
			}
			const scopeSel = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-scope-select"));
			scopeSel?.addEventListener("change", () => {
				applyBoardScope(scopeSel.value || "all");
			});
			for (const btn of container.querySelectorAll("[data-board-sort]")) {
				btn.addEventListener("click", () => {
					const s = btn.getAttribute("data-board-sort");
					if (s === "hot" || s === "new" || s === "top" || s === "old") {
						state.boardSort = s;
						renderActiveTab();
					}
				});
			}
			for (const btn of container.querySelectorAll("[data-board-topic]")) {
				btn.addEventListener("click", () => {
					const tp = btn.getAttribute("data-board-topic") || "";
					state.boardTopic = state.boardTopic === tp ? "" : tp;
					state.boardActiveThreadId = null;
					renderActiveTab();
				});
			}
			document.getElementById("btn-clear-topic")?.addEventListener("click", () => {
				state.boardTopic = "";
				renderActiveTab();
			});
			for (const btn of container.querySelectorAll("[data-toggle-expand]")) {
				btn.addEventListener("click", () => {
					const pid = btn.getAttribute("data-toggle-expand") || "";
					if (state.expandedFeedPosts.has(pid)) state.expandedFeedPosts.delete(pid);
					else state.expandedFeedPosts.add(pid);
					renderActiveTab();
				});
			}
			for (const btn of container.querySelectorAll("[data-dm-key]")) {
				btn.addEventListener("click", () => {
					const key = btn.getAttribute("data-dm-key");
					if (key) {
						state.boardActiveDmKey = key;
						renderActiveTab();
					}
				});
			}
			const composeTargetEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-compose-target"));
			const composeKindEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-compose-kind"));
			const syncComposerKindVisibility = () => {
				if (!composeTargetEl || !composeKindEl) return;
				const isPost = composeTargetEl.value.startsWith("__post:");
				composeKindEl.style.display = isPost ? "" : "none";
			};
			syncComposerKindVisibility();
			composeTargetEl?.addEventListener("change", syncComposerKindVisibility);
			document.getElementById("btn-board-compose-send")?.addEventListener("click", () => {
				const inp = /** @type {HTMLInputElement | null} */ (document.getElementById("board-compose-text"));
				const tgt = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-compose-target"));
				const knd = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-compose-kind"));
				const msg = inp?.value.trim() || "";
				if (!msg) return;
				const targetVal = tgt?.value || "__post:swarm__";
				if (targetVal.startsWith("__post:") && targetVal.endsWith("__")) {
					const chan = targetVal.slice("__post:".length, -2) || "swarm";
					void createResearcherBoardPost({
						channel: chan,
						kind: knd?.value || "update",
						body: msg,
						subtreeId: scopeFamily && scopeFamily.channel === chan ? scopeFamily.id : undefined,
					});
				} else if (targetVal === "__steer_all__") {
					void sendControlCommand({ type: "steer", message: msg, scope: "both" });
				} else if (targetVal.startsWith("__steer:") && targetVal.endsWith("__")) {
					const targetAgentId = targetVal.slice("__steer:".length, -2);
					void sendControlCommand({ type: "steer", message: msg, targetAgentId, scope: "live_workers" });
				}
				if (inp) inp.value = "";
			});
			for (const btn of container.querySelectorAll("[data-react-post]")) {
				btn.addEventListener("click", () => {
					const pid = btn.getAttribute("data-react-post");
					const kind = btn.getAttribute("data-react-kind");
					const active = btn.getAttribute("data-react-active") === "1";
					if (pid && (kind === "confirm" || kind === "useful" || kind === "dispute")) {
						void reactToBoardPost(pid, kind, active);
					}
				});
			}
			const searchEl = /** @type {HTMLInputElement | null} */ (document.getElementById("board-search"));
			searchEl?.addEventListener("input", () => {
				state.boardSearch = searchEl.value;
				renderActiveTab();
			});
			const kindEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-kind"));
			kindEl?.addEventListener("change", () => {
				state.boardKind = kindEl.value;
				renderActiveTab();
			});
			const authorEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("board-author"));
			authorEl?.addEventListener("change", () => {
				state.boardAuthor = authorEl.value;
				renderActiveTab();
			});
			const outdatedEl = /** @type {HTMLInputElement | null} */ (document.getElementById("board-outdated"));
			outdatedEl?.addEventListener("change", () => {
				state.boardShowOutdated = outdatedEl.checked;
				renderActiveTab();
			});
			for (const el of container.querySelectorAll("[data-open-thread]")) {
				el.addEventListener("click", () => {
					const pid = el.getAttribute("data-open-thread");
					if (pid) {
						state.boardActiveThreadId = pid;
						renderActiveTab();
					}
				});
			}
			document.getElementById("btn-board-back")?.addEventListener("click", () => {
				state.boardActiveThreadId = null;
				renderActiveTab();
			});
			for (const btn of container.querySelectorAll("[data-collapse-comment]")) {
				btn.addEventListener("click", () => {
					const cid = btn.getAttribute("data-collapse-comment") || "";
					if (state.collapsedComments.has(cid)) state.collapsedComments.delete(cid);
					else state.collapsedComments.add(cid);
					renderActiveTab();
				});
			}
		}

		// =========================================================================
		// TAB 3: SPEND (SWARM TOTAL + JEV + EXTRACURRICULAR + PROVIDERS + AGENTS)
		// =========================================================================

		/** @param {SpendPoint[]} series */
		function renderSpendChartSvg(series) {
			if (series.length < 2) {
				return `<div class="muted" style="padding:16px 4px;font-size:12px;">Need at least 2 budget/turn checkpoints to plot spend trajectory (${series.length} recorded).</div>`;
			}
			const W = 820;
			const H = 216;
			const padL = 62;
			const padR = 32;
			const padT = 16;
			const padB = 34;
			const plotW = W - padL - padR;
			const plotH = H - padT - padB;

			const t0 = series[0].ts;
			const t1 = Math.max(t0 + 1, series[series.length - 1].ts);
			const maxTok = Math.max(1, series[series.length - 1].cumTokens);

			const xOf = (/** @type {number} */ ts) => padL + ((ts - t0) / (t1 - t0)) * plotW;
			const yOf = (/** @type {number} */ tok) => padT + plotH - (tok / maxTok) * plotH;

			const totalPts = series.map((p) => `${xOf(p.ts).toFixed(1)},${yOf(p.cumTokens).toFixed(1)}`).join(" ");
			const cachedPts = series.map((p) => `${xOf(p.ts).toFixed(1)},${yOf(p.cumCachedTokens).toFixed(1)}`).join(" ");
			const areaTotal = `M ${padL},${padT + plotH} L ${totalPts} L ${xOf(series[series.length - 1].ts).toFixed(1)},${padT + plotH} Z`;
			const areaCached = `M ${padL},${padT + plotH} L ${cachedPts} L ${xOf(series[series.length - 1].ts).toFixed(1)},${padT + plotH} Z`;

			const yTicks = [0, 0.25, 0.5, 0.75, 1];
			const gridSvg = yTicks
				.map((f) => {
					const y = padT + plotH - f * plotH;
					return `
						<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#e6e1d4" stroke-width="1" />
						<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#7a7467" font-size="10.5" font-family="IBM Plex Mono, monospace">${esc(fmtTokens(maxTok * f))}</text>
					`;
				})
				.join("");

			const xTicks = [0, 0.25, 0.5, 0.75, 1];
			const xAxisSvg = xTicks
				.map((f) => {
					const ts = t0 + f * (t1 - t0);
					const x = xOf(ts);
					const anchor = f === 0 ? "start" : f === 1 ? "end" : "middle";
					return `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="${anchor}" fill="#7a7467" font-size="10.5" font-family="IBM Plex Mono, monospace">${esc(fmtDuration(ts - t0))}</text>`;
				})
				.join("");

			const dots = series
				.map((p) => {
					const title = `#${p.seq} (${fmtDuration(p.ts - t0)}) · ${agentHandle(p.agentId)} (${p.driverId || ""}) · +${fmtTokens(p.deltaTokens)} → ${fmtTokens(p.cumTokens)} tok${p.cumUsd > 0 ? ` · ${fmtUsd(p.cumUsd)}` : ""}`;
					return `<circle cx="${xOf(p.ts).toFixed(1)}" cy="${yOf(p.cumTokens).toFixed(1)}" r="3" fill="#1d4e78"><title>${esc(title)}</title></circle>`;
				})
				.join("");

			return `
				<svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block;">
					${gridSvg}
					<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#c9c1af" stroke-width="1" />
					<line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#c9c1af" stroke-width="1" />
					<path d="${areaTotal}" fill="#1d4e78" fill-opacity="0.10" />
					<path d="${areaCached}" fill="#2c7a5b" fill-opacity="0.18" />
					<polyline points="${totalPts}" fill="none" stroke="#1d4e78" stroke-width="2" />
					<polyline points="${cachedPts}" fill="none" stroke="#2c7a5b" stroke-width="1.5" stroke-dasharray="4 3" />
					${dots}
					${xAxisSvg}
				</svg>
				<div class="legend-row">
					<span class="legend-item"><span class="swatch seg-input"></span>Cumulative tokens (${fmtTokens(maxTok)})</span>
					<span class="legend-item"><span class="swatch seg-cached"></span>Cumulative cached reads (${fmtTokens(series[series.length - 1].cumCachedTokens)})</span>
					<span class="muted">Hover checkpoints for turn detail</span>
				</div>
			`;
		}

		/** @param {string} bucketId */
		function bucketSwatchClass(bucketId) {
			switch (bucketId) {
				case "core_worker": return "seg-worker";
				case "orchestration": return "seg-orch";
				case "extracurricular": return "seg-extra";
				case "jev": return "seg-jev";
				default: return "seg-unattr";
			}
		}

		/**
		 * @param {HTMLElement} container
		 * @param {RunDetail} detail
		 */
		function renderSpendTab(container, detail) {
			const t = detail.telemetry;
			const sb = t.spendBreakdown;
			const jev = t.jev;
			const tok = t.tokens;
			const budgetTok = Number(detail.run.budget?.tokens || 0);
			const budgetUsd = Number(detail.run.budget?.usd || 0);
			const sumParts = Math.max(1, tok.input + tok.cached + tok.cacheWrite + tok.output + tok.reasoning);
			const pct = (/** @type {number} */ v) => ((v / sumParts) * 100).toFixed(2);

			const bucketBarSegs = sb.buckets
				.filter((b) => b.tokens > 0)
				.map(
					(b) =>
						`<div class="bar-seg ${bucketSwatchClass(b.id)}" style="width:${(b.shareOfTotalTokens * 100).toFixed(2)}%" title="${esc(b.label)}: ${fmtTokens(b.tokens)} tok (${fmtPct(b.shareOfTotalTokens)})"></div>`,
				)
				.join("");

			const totalSummaryHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Swarm Total Spend &amp; Cost Allocation</h2>
						<span class="num" style="font-weight:600;">
							Grand Total: ${fmtTokens(sb.grandTotalTokens)} tok · ${fmtUsd(sb.grandTotalUsd)}
							${budgetTok > 0 ? ` · Cap ${fmtPct(sb.grandTotalTokens / budgetTok)}` : ""}
							${budgetUsd > 0 ? ` · USD Cap ${fmtPct(sb.grandTotalUsd / budgetUsd)}` : ""}
						</span>
					</div>
					<div class="panel-body">
						<div class="bar-track lg" style="margin-bottom:8px;">${bucketBarSegs || `<div class="bar-seg seg-unattr" style="width:100%"></div>`}</div>
						<div class="legend-row">
							${sb.buckets
								.map(
									(b) =>
										`<span class="legend-item"><span class="swatch ${bucketSwatchClass(b.id)}"></span>${esc(b.label)} <strong class="num">${fmtTokens(b.tokens)}</strong> <span class="num muted">(${fmtPct(b.shareOfTotalTokens)})</span></span>`,
								)
								.join("")}
						</div>
					</div>
					<div class="panel-body flush" style="border-top:1px solid var(--hairline);">
						<table class="data-table">
							<thead>
								<tr>
									<th>Spend Bucket</th>
									<th class="r">Agents</th>
									<th class="r">Turns / Calls</th>
									<th class="r">Total Tokens</th>
									<th class="r">Share</th>
									<th class="r">Cached</th>
									<th class="r">Output</th>
									<th class="r">USD</th>
									<th class="r">Exec / Latency</th>
								</tr>
							</thead>
							<tbody>
								${sb.buckets
									.map(
										(b) => `<tr>
											<td><span class="swatch ${bucketSwatchClass(b.id)}" style="margin-right:7px;vertical-align:middle;"></span><strong>${esc(b.label)}</strong></td>
											<td class="r num">${b.id === "jev" ? "—" : b.agents}</td>
											<td class="r num">${b.callsOrTurns}</td>
											<td class="r num" style="font-weight:600">${fmtTokens(b.tokens)}</td>
											<td class="r num">${fmtPct(b.shareOfTotalTokens)}</td>
											<td class="r num">${fmtTokens(b.cachedTokens)}</td>
											<td class="r num">${fmtTokens(b.outputTokens)}</td>
											<td class="r num" style="font-weight:600">${fmtUsd(b.usd)}</td>
											<td class="r num">${fmtDuration(b.execMs)}</td>
										</tr>`,
									)
									.join("")}
								<tr style="background:var(--paper);font-weight:600;">
									<td>Grand Total (Swarm + Jev)</td>
									<td class="r num">${detail.agents.length}</td>
									<td class="r num">${tok.turns}t + ${jev.calls}j</td>
									<td class="r num">${fmtTokens(sb.grandTotalTokens)}</td>
									<td class="r num">100.0%</td>
									<td class="r num">${fmtTokens(tok.cached)}</td>
									<td class="r num">${fmtTokens(tok.output + jev.outputTokens)}</td>
									<td class="r num">${fmtUsd(sb.grandTotalUsd)}</td>
									<td class="r num">${fmtDuration(t.timing.execMs + jev.totalLatencyMs)}</td>
								</tr>
							</tbody>
						</table>
					</div>
				</div>
			`;

			const jevShareOfGrand = sb.grandTotalTokens > 0 ? jev.inputTokens / sb.grandTotalTokens : 0;
			const jevPanelHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Jev Spend (System-1 Decision Model)</h2>
						<span class="num">
							<span class="st st-jev">${jev.calls} calls · ${jev.questions} questions</span>
							<strong style="margin-left:6px;">${fmtTokens(jev.inputTokens)} in tok</strong>
							<span class="muted"> · 0 out · ${fmtPct(jevShareOfGrand)} of swarm${jev.usd > 0 ? ` · ${fmtUsd(jev.usd)}` : ""}</span>
						</span>
					</div>
					<div class="panel-body flush">
						${
							jev.calls === 0
								? `<div class="empty-state" style="padding:14px;">No Jev (<code>decision.evaluated</code>) calls recorded in this run.</div>`
								: `<div style="padding:10px 14px;border-bottom:1px solid var(--hairline);background:var(--surface);display:flex;flex-wrap:wrap;gap:16px;font-size:12px;">
										<span>Provider: <strong class="mono">${esc(jev.providers.join(", ") || "typesafe-jev")}</strong></span>
										<span>Models: <strong class="mono">${esc(jev.models.join(", ") || "jev")}</strong></span>
										<span>Total Latency: <strong class="num">${fmtDuration(jev.totalLatencyMs)}</strong></span>
										<span>Avg Latency: <strong class="num">${fmtDuration(jev.avgLatencyMs)}</strong></span>
										<span>Input / Call: <strong class="num">${fmtTokens(Math.round(jev.inputTokens / Math.max(1, jev.calls)))}</strong></span>
									</div>
									<table class="data-table">
										<thead>
											<tr>
												<th>Jev Purpose</th>
												<th class="r">Calls</th>
												<th class="r">Questions</th>
												<th class="r">Input Tokens</th>
												<th class="r">Share of Jev</th>
												<th class="r">Avg Latency</th>
												<th class="r">Total Latency</th>
											</tr>
										</thead>
										<tbody>
											${jev.byPurpose
												.map((p) => {
													const pShare = jev.inputTokens > 0 ? p.inputTokens / jev.inputTokens : 0;
													return `<tr>
														<td class="mono" style="font-weight:500">${esc(p.purpose)}</td>
														<td class="r num">${p.calls}</td>
														<td class="r num">${p.questions}</td>
														<td class="r num" style="font-weight:600">${fmtTokens(p.inputTokens)}</td>
														<td class="r num">${fmtPct(pShare)}</td>
														<td class="r num">${fmtDuration(p.avgLatencyMs)}</td>
														<td class="r num">${fmtDuration(p.totalLatencyMs)}</td>
													</tr>`;
												})
												.join("")}
										</tbody>
									</table>
									<details style="border-top:1px solid var(--hairline);">
										<summary style="padding:8px 14px;cursor:pointer;font-size:12px;font-weight:500;color:var(--ink-2);background:var(--paper);">
											Recent Jev Calls (${jev.recentCalls.length})
										</summary>
										<table class="data-table">
											<thead><tr><th>Seq</th><th>Offset</th><th>Purpose</th><th>Model</th><th class="r">Q</th><th class="r">In Tok</th><th class="r">Latency</th><th>Choice / Conf</th></tr></thead>
											<tbody>
												${[...jev.recentCalls]
													.reverse()
													.slice(0, 30)
													.map(
														(c) => `<tr>
															<td class="num muted">#${c.seq}</td>
															<td class="num muted">${esc(fmtRelOffset(c.ts))}</td>
															<td class="mono">${esc(c.purpose)}</td>
															<td class="mono muted">${esc(c.model)}</td>
															<td class="r num">${c.questionCount}</td>
															<td class="r num">${fmtTokens(c.inputTokens)}</td>
															<td class="r num">${fmtDuration(c.latencyMs)}</td>
															<td class="mono">${c.choice ? `${esc(c.choice)}${c.confidence !== undefined ? ` (${fmtPct(c.confidence)})` : ""}` : "—"}</td>
														</tr>`,
													)
													.join("")}
											</tbody>
										</table>
									</details>`
						}
					</div>
				</div>
			`;

			const extraShareOfGrand = sb.grandTotalTokens > 0 ? sb.extracurricularTokens / sb.grandTotalTokens : 0;
			const computeEntries = Object.entries(sb.computeUnits);
			const extraPanelHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Extracurricular &amp; Harness Auxiliary Spend</h2>
						<span class="num">
							<span class="st st-aux">${sb.extracurricularByCategory.reduce((a, c) => a + c.agents, 0)} aux agents</span>
							<strong style="margin-left:6px;">${fmtTokens(sb.extracurricularTokens)} tok</strong>
							<span class="muted"> · ${fmtPct(extraShareOfGrand)} of swarm · ${fmtUsd(sb.extracurricularUsd)}</span>
						</span>
					</div>
					<div class="panel-body flush">
						${
							sb.extracurricularByCategory.length === 0
								? `<div class="empty-state" style="padding:14px;">No extracurricular auxiliary agents (Bound Analyst, Dreamer, Trust Reviewers, Integrators, Sidekicks, or Wrap-up) spawned in this run.</div>`
								: `<table class="data-table">
									<thead>
										<tr>
											<th>Category</th>
											<th class="r">Agents</th>
											<th class="r">Turns</th>
											<th class="r">Tokens</th>
											<th class="r">% Swarm</th>
											<th class="r">Cached</th>
											<th class="r">Output</th>
											<th class="r">USD</th>
											<th class="r">Exec</th>
											<th>Agent Handles</th>
										</tr>
									</thead>
									<tbody>
										${sb.extracurricularByCategory
											.map((c) => {
												const share = sb.grandTotalTokens > 0 ? c.tokens / sb.grandTotalTokens : 0;
												return `<tr>
													<td>
														<strong>${esc(c.label)}</strong>
														<div class="muted" style="font-size:11px;">${esc(c.description)}</div>
													</td>
													<td class="r num">${c.running > 0 ? `${c.running}/${c.agents}` : c.agents}</td>
													<td class="r num">${c.turns}</td>
													<td class="r num" style="font-weight:600">${fmtTokens(c.tokens)}</td>
													<td class="r num">${fmtPct(share)}</td>
													<td class="r num">${fmtTokens(c.cachedTokens)}</td>
													<td class="r num">${fmtTokens(c.outputTokens)}</td>
													<td class="r num">${fmtUsd(c.usd)}</td>
													<td class="r num">${fmtDuration(c.execMs)}</td>
													<td>${c.agentIds.map((id) => agentButton(id)).join(", ")}</td>
												</tr>`;
											})
											.join("")}
									</tbody>
								</table>`
						}
						${
							computeEntries.length > 0
								? `<div style="border-top:1px solid var(--hairline);padding:10px 14px;background:var(--paper);">
										<div style="font-weight:600;font-size:12px;margin-bottom:6px;">Non-Token Compute / Pool Units</div>
										<div style="display:flex;flex-wrap:wrap;gap:14px;font-size:12px;">
											${computeEntries
												.map(([k, v]) => `<span><span class="mono muted">${esc(k)}:</span> <strong class="num">${Number(v).toFixed(2)}</strong></span>`)
												.join("")}
										</div>
									</div>`
								: ""
						}
					</div>
				</div>
			`;

			const compositionAndChartHtml = `
				<div class="grid-2">
					<div class="panel">
						<div class="panel-head">
							<h2>Token Composition (LLM Agents)</h2>
							<span class="num sec">Cache hit ${fmtPct(tok.cacheHitRate)}</span>
						</div>
						<div class="panel-body">
							<div class="bar-track lg">
								<div class="bar-seg seg-input" style="width:${pct(tok.input)}%" title="Uncached input: ${fmtTokens(tok.input)}"></div>
								<div class="bar-seg seg-cached" style="width:${pct(tok.cached)}%" title="Cached read: ${fmtTokens(tok.cached)}"></div>
								<div class="bar-seg seg-cachewrite" style="width:${pct(tok.cacheWrite)}%" title="Cache write: ${fmtTokens(tok.cacheWrite)}"></div>
								<div class="bar-seg seg-output" style="width:${pct(tok.output)}%" title="Output: ${fmtTokens(tok.output)}"></div>
								<div class="bar-seg seg-reasoning" style="width:${pct(tok.reasoning)}%" title="Reasoning: ${fmtTokens(tok.reasoning)}"></div>
							</div>
							<div class="legend-row">
								<span class="legend-item"><span class="swatch seg-input"></span>Input <strong class="num">${fmtTokens(tok.input)}</strong></span>
								<span class="legend-item"><span class="swatch seg-cached"></span>Cached read <strong class="num">${fmtTokens(tok.cached)}</strong></span>
								<span class="legend-item"><span class="swatch seg-cachewrite"></span>Cache write <strong class="num">${fmtTokens(tok.cacheWrite)}</strong></span>
								<span class="legend-item"><span class="swatch seg-output"></span>Output <strong class="num">${fmtTokens(tok.output)}</strong></span>
								<span class="legend-item"><span class="swatch seg-reasoning"></span>Reasoning <strong class="num">${fmtTokens(tok.reasoning)}</strong></span>
							</div>
							${
								budgetTok > 0 || budgetUsd > 0
									? `<div class="muted mono" style="margin-top:12px;padding-top:8px;border-top:1px solid var(--hairline);font-size:11.5px;">
											${budgetTok > 0 ? `Token cap: ${fmtTokens(sb.grandTotalTokens)} / ${fmtTokens(budgetTok)} (${fmtPct(sb.grandTotalTokens / budgetTok)})` : ""}
											${budgetTok > 0 && budgetUsd > 0 ? " · " : ""}
											${budgetUsd > 0 ? `USD cap: ${fmtUsd(sb.grandTotalUsd)} / ${fmtUsd(budgetUsd)} (${fmtPct(sb.grandTotalUsd / budgetUsd)})` : ""}
										</div>`
									: ""
							}
						</div>
					</div>
					<div class="panel">
						<div class="panel-head">
							<h2>Cumulative Spend Trajectory</h2>
							<span class="num muted">${t.spendSeries.length} checkpoints</span>
						</div>
						<div class="panel-body">${renderSpendChartSvg(t.spendSeries)}</div>
					</div>
				</div>
			`;

			const maxProvTok = Math.max(1, ...t.byProvider.map((p) => p.tokens), jev.inputTokens);
			const now = Date.now();
			const jevProvRowHtml =
				jev.calls > 0
					? `<tr>
							<td class="mono" style="font-weight:600">${esc(jev.providers.join(", ") || "typesafe-jev")} <span class="st st-jev">System-1</span></td>
							<td class="mono muted" style="font-size:11.5px">${esc(jev.models.join(", ") || "jev")}</td>
							<td><span class="st st-healthy">system-1</span></td>
							<td class="r num">—</td>
							<td class="r num">${jev.calls} calls</td>
							<td class="r num" style="font-weight:600">${fmtTokens(jev.inputTokens)}</td>
							<td><div class="bar-track"><div class="bar-seg seg-jev" style="width:${Math.min(100, (jev.inputTokens / maxProvTok) * 100).toFixed(1)}%"></div></div></td>
							<td class="r num">0</td>
							<td class="r num">${fmtTokens(jev.outputTokens)}</td>
							<td class="r num">${fmtUsd(jev.usd)}</td>
							<td class="r num">${fmtDuration(jev.totalLatencyMs)}</td>
						</tr>`
					: "";

			const providersHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Spend by Provider / Driver</h2>
						<span class="num muted">${t.byProvider.length + (jev.calls > 0 ? 1 : 0)} providers</span>
					</div>
					<div class="panel-body flush">
						<table class="data-table">
							<thead>
								<tr>
									<th>Driver</th>
									<th>Models</th>
									<th>Quota State</th>
									<th class="r">Agents</th>
									<th class="r">Turns / Calls</th>
									<th class="r">Total Tok</th>
									<th style="width:110px">Share</th>
									<th class="r">Cached</th>
									<th class="r">Output</th>
									<th class="r">USD</th>
									<th class="r">Exec</th>
								</tr>
							</thead>
							<tbody>
								${
									t.byProvider.length === 0 && jev.calls === 0
										? `<tr><td colspan="11" class="muted">No provider spend recorded yet.</td></tr>`
										: t.byProvider
												.map((p) => {
													const coolRem = p.cooldownUntil && p.cooldownUntil > now ? ` (${fmtDuration(p.cooldownUntil - now)})` : "";
													const share = Math.min(100, (p.tokens / maxProvTok) * 100);
													return `<tr>
														<td class="mono" style="font-weight:600">${esc(p.driverId)}</td>
														<td class="mono muted" style="font-size:11.5px">${esc(p.models.join(", ") || "—")}</td>
														<td>${statusBadge(p.quotaState)}${coolRem ? `<span class="num muted">${esc(coolRem)}</span>` : ""}</td>
														<td class="r num">${p.agents}</td>
														<td class="r num">${p.turns}</td>
														<td class="r num" style="font-weight:600">${fmtTokens(p.tokens)}</td>
														<td><div class="bar-track"><div class="bar-seg seg-input" style="width:${share.toFixed(1)}%"></div></div></td>
														<td class="r num">${fmtTokens(p.cachedTokens)}</td>
														<td class="r num">${fmtTokens(p.outputTokens)}</td>
														<td class="r num">${fmtUsd(p.usd)}</td>
														<td class="r num">${fmtDuration(p.execMs)}</td>
													</tr>`;
												})
												.join("") + jevProvRowHtml
								}
							</tbody>
						</table>
					</div>
				</div>
			`;

			const maxFamTok = Math.max(1, ...t.families.map((f) => f.tokens));
			const famAndRoleHtml = `
				<div class="grid-2">
					<div class="panel">
						<div class="panel-head">
							<h2>Spend by Subtree / Family</h2>
							<span class="muted" style="font-size:11.5px">Click a row to inspect subtree</span>
						</div>
						<div class="panel-body flush">
							<table class="data-table">
								<thead><tr><th>Subtree</th><th>Status</th><th class="r">Agents</th><th class="r">Tokens</th><th style="width:76px">Share</th><th class="r">USD</th><th class="r">Best</th></tr></thead>
								<tbody>
									${t.families
										.map((f) => {
											const share = Math.min(100, (f.tokens / maxFamTok) * 100);
											return `<tr class="clickable" data-open-subtree="${esc(f.id)}">
												<td><strong>${esc(f.name)}</strong>${f.nicheTag ? `<div class="mono muted" style="font-size:11px">${esc(f.nicheTag)}</div>` : ""}</td>
												<td>${statusBadge(f.status)}</td>
												<td class="r num">${f.agentIds.length}</td>
												<td class="r num">${fmtTokens(f.tokens)}</td>
												<td><div class="bar-track"><div class="bar-seg seg-cached" style="width:${share.toFixed(1)}%"></div></div></td>
												<td class="r num">${fmtUsd(f.usd)}</td>
												<td class="r num">${f.bestScore !== null ? f.bestScore.toFixed(3) : "—"}</td>
											</tr>`;
										})
										.join("")}
								</tbody>
							</table>
						</div>
					</div>
					<div class="panel">
						<div class="panel-head">
							<h2>Spend by Role</h2>
							<span class="num muted">${t.byRole.length} roles</span>
						</div>
						<div class="panel-body flush">
							<table class="data-table">
								<thead><tr><th>Role</th><th class="r">Agents</th><th class="r">Turns</th><th class="r">Tokens</th><th class="r">USD</th><th class="r">Exec</th></tr></thead>
								<tbody>
									${t.byRole
										.map(
											(r) => `<tr>
												<td class="mono" style="font-weight:500">${esc(r.role)}</td>
												<td class="r num">${r.running > 0 ? `${r.running}/${r.agents}` : r.agents}</td>
												<td class="r num">${r.turns}</td>
												<td class="r num">${fmtTokens(r.tokens)}</td>
												<td class="r num">${fmtUsd(r.usd)}</td>
												<td class="r num">${fmtDuration(r.execMs)}</td>
											</tr>`,
										)
										.join("")}
								</tbody>
							</table>
						</div>
					</div>
				</div>
			`;

			const filteredAgents = detail.agents
				.filter((a) => {
					const sum = t.byAgent[a.id];
					if (state.spendCategoryFilter !== "all" && sum?.spendGroup !== state.spendCategoryFilter) return false;
					return true;
				})
				.sort((a, b) => (t.byAgent[b.id]?.tokens || 0) - (t.byAgent[a.id]?.tokens || 0));

			const agentsTableHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Per-Agent Spend &amp; Efficiency (${filteredAgents.length})</h2>
						<select id="spend-cat-filter" class="select">
							<option value="all" ${state.spendCategoryFilter === "all" ? "selected" : ""}>All categories</option>
							<option value="core_worker" ${state.spendCategoryFilter === "core_worker" ? "selected" : ""}>Core Workers</option>
							<option value="orchestration" ${state.spendCategoryFilter === "orchestration" ? "selected" : ""}>Directors &amp; Planners</option>
							<option value="extracurricular" ${state.spendCategoryFilter === "extracurricular" ? "selected" : ""}>Extracurricular (Aux)</option>
						</select>
					</div>
					<div class="panel-body flush">
						<table class="data-table">
							<thead>
								<tr>
									<th>Agent</th>
									<th>Category</th>
									<th>Driver / Model</th>
									<th>Status</th>
									<th class="r">Turns</th>
									<th class="r">Tokens</th>
									<th class="r">% Swarm</th>
									<th class="r">Cache %</th>
									<th class="r">USD</th>
									<th class="r">Exec</th>
								</tr>
							</thead>
							<tbody>
								${filteredAgents
									.map((a) => {
										const s = t.byAgent[a.id];
										const share = sb.grandTotalTokens > 0 ? (s?.tokens || 0) / sb.grandTotalTokens : 0;
										const isAux = s?.spendGroup === "extracurricular";
										return `<tr class="clickable" data-open-agent="${esc(a.id)}">
											<td class="mono" style="font-weight:500;color:var(--accent)">${esc(a.handle)}</td>
											<td><span class="st ${isAux ? "st-aux" : "st-neutral"}">${esc(spendSubcategoryLabel(s?.spendSubcategory || "worker"))}</span></td>
											<td class="mono muted">${esc(a.driverId)}${a.model ? ` / ${esc(a.model)}` : ""}</td>
											<td>${statusBadge(a.status)}</td>
											<td class="r num">${s?.turns ?? a.turns}</td>
											<td class="r num" style="font-weight:600">${fmtTokens(s?.tokens || 0)}</td>
											<td class="r num">${fmtPct(share)}</td>
											<td class="r num">${fmtPct(s?.cacheHitRate)}</td>
											<td class="r num">${fmtUsd(s?.usd || 0)}</td>
											<td class="r num">${fmtDuration(s?.execMs || 0)}</td>
										</tr>`;
									})
									.join("")}
							</tbody>
						</table>
					</div>
				</div>
			`;

			container.innerHTML = `<div class="page-container">${totalSummaryHtml + jevPanelHtml + extraPanelHtml + compositionAndChartHtml + providersHtml + famAndRoleHtml + agentsTableHtml}</div>`;

			const catSel = /** @type {HTMLSelectElement | null} */ (document.getElementById("spend-cat-filter"));
			catSel?.addEventListener("change", () => {
				state.spendCategoryFilter = catSel.value;
				renderActiveTab();
			});
		}

		// =========================================================================
		// TAB 4: TELEMETRY (EVERYTHING ELSE)
		// =========================================================================

		/**
		 * @param {HTMLElement} container
		 * @param {RunDetail} detail
		 */
		function renderTelemetryTab(container, detail) {
			const t = detail.telemetry;
			const workCount = detail.findings.length + detail.tasks.length + detail.jobs.length;
			const reportsCount = detail.reports.length + state.briefs.length;

			const subtabsHtml = `
				<div class="subtabs">
					<button class="subtab-btn ${state.telemetrySubtab === "stream" ? "active" : ""}" data-tel-sub="stream">Event Stream <span class="nav-count">${t.totalEvents}</span></button>
					<button class="subtab-btn ${state.telemetrySubtab === "work" ? "active" : ""}" data-tel-sub="work">Findings, Tasks &amp; Jobs <span class="nav-count">${workCount}</span></button>
					<button class="subtab-btn ${state.telemetrySubtab === "systems" ? "active" : ""}" data-tel-sub="systems">Tools, Quotas &amp; Milestones <span class="nav-count">${t.toolStats.totalCalls}</span></button>
					<button class="subtab-btn ${state.telemetrySubtab === "reports" ? "active" : ""}" data-tel-sub="reports">Goal, Reports &amp; Briefs <span class="nav-count">${reportsCount}</span></button>
				</div>
			`;

			let bodyHtml = "";
			if (state.telemetrySubtab === "stream") {
				bodyHtml = buildTelemetryStreamHtml(detail);
			} else if (state.telemetrySubtab === "work") {
				bodyHtml = buildTelemetryWorkHtml(detail);
			} else if (state.telemetrySubtab === "systems") {
				bodyHtml = buildTelemetrySystemsHtml(detail);
			} else {
				bodyHtml = buildTelemetryReportsHtml(detail);
			}

			container.innerHTML = `<div class="page-container">${subtabsHtml + bodyHtml}</div>`;

			for (const btn of container.querySelectorAll("[data-tel-sub]")) {
				btn.addEventListener("click", () => {
					const st = btn.getAttribute("data-tel-sub");
					if (st === "stream" || st === "work" || st === "systems" || st === "reports") {
						state.telemetrySubtab = st;
						renderActiveTab();
					}
				});
			}

			if (state.telemetrySubtab === "stream") {
				document.getElementById("btn-sse-pause")?.addEventListener("click", () => {
					state.ssePaused = !state.ssePaused;
					updateSseBadge();
					renderActiveTab();
				});
				const catEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("ev-cat"));
				catEl?.addEventListener("change", () => {
					state.evCategory = catEl.value;
					renderActiveTab();
				});
				const agEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("ev-agent"));
				agEl?.addEventListener("change", () => {
					state.evAgentFilter = agEl.value;
					renderActiveTab();
				});
				const searchEl = /** @type {HTMLInputElement | null} */ (document.getElementById("ev-search"));
				searchEl?.addEventListener("input", () => {
					state.evSearch = searchEl.value;
					renderActiveTab();
				});
				for (const btn of container.querySelectorAll("[data-ev-type]")) {
					btn.addEventListener("click", () => {
						state.evTypeFilter = btn.getAttribute("data-ev-type") || "";
						renderActiveTab();
					});
				}
				for (const row of container.querySelectorAll("[data-toggle-ev]")) {
					row.addEventListener("click", (e) => {
						const target = /** @type {HTMLElement | null} */ (e.target);
						if (target && target.closest("[data-open-agent]")) return;
						const seq = Number(row.getAttribute("data-toggle-ev"));
						if (state.expandedEventSeqs.has(seq)) state.expandedEventSeqs.delete(seq);
						else state.expandedEventSeqs.add(seq);
						renderActiveTab();
					});
				}
			}
		}

		/** @param {RunDetail} detail */
		function buildTelemetryStreamHtml(detail) {
			const t = detail.telemetry;
			const searchQ = state.evSearch.trim().toLowerCase();

			const filtered = state.liveEvents.filter((ev) => {
				if (state.evCategory !== "all" && eventCategory(ev.type) !== state.evCategory) return false;
				if (state.evTypeFilter && ev.type !== state.evTypeFilter) return false;
				if (state.evAgentFilter !== "all" && ev.nodeId !== state.evAgentFilter) return false;
				if (searchQ) {
					const s = `${ev.type} ${agentHandle(ev.nodeId)} ${summarizeEvent(ev)}`.toLowerCase();
					if (!s.includes(searchQ)) return false;
				}
				return true;
			});

			const ordered = [...filtered].reverse().slice(0, 250);
			const topEventTypes = Object.entries(t.eventCounts)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 14);

			return `
				<div class="telemetry-toolbar">
					<button id="btn-sse-pause" class="btn btn-sm">${state.ssePaused ? "Resume stream" : "Pause stream"}</button>
					<select id="ev-cat" class="select">
						<option value="all" ${state.evCategory === "all" ? "selected" : ""}>All categories</option>
						<option value="tools" ${state.evCategory === "tools" ? "selected" : ""}>Tools &amp; MCP</option>
						<option value="turns" ${state.evCategory === "turns" ? "selected" : ""}>Turns &amp; Budget</option>
						<option value="decisions" ${state.evCategory === "decisions" ? "selected" : ""}>Jev Decisions</option>
						<option value="board" ${state.evCategory === "board" ? "selected" : ""}>Swarm Reddit (Board &amp; DMs)</option>
						<option value="findings" ${state.evCategory === "findings" ? "selected" : ""}>Findings &amp; Verdicts</option>
						<option value="evolution" ${state.evCategory === "evolution" ? "selected" : ""}>Evolution &amp; Bounds</option>
						<option value="quotas" ${state.evCategory === "quotas" ? "selected" : ""}>Quotas &amp; Governor</option>
						<option value="control" ${state.evCategory === "control" ? "selected" : ""}>Control, Handoffs &amp; Errors</option>
					</select>
					<select id="ev-agent" class="select">
						<option value="all">All agents</option>
						${detail.agents
							.map((a) => `<option value="${esc(a.id)}" ${state.evAgentFilter === a.id ? "selected" : ""}>${esc(a.handle)}</option>`)
							.join("")}
					</select>
					<input id="ev-search" class="input" type="search" style="flex:1;min-width:200px" placeholder="Filter live events by type, tool, or payload…" value="${esc(state.evSearch)}" />
					<span class="num muted" style="font-size:12px;">Showing ${ordered.length} of ${state.liveEvents.length} buffered (${t.totalEvents} total)</span>
				</div>
				<div class="ev-type-strip">
					<button class="chan-btn ${state.evTypeFilter === "" ? "active" : ""}" data-ev-type="">All types</button>
					${topEventTypes
						.map(
							([typ, cnt]) =>
								`<button class="chan-btn ${state.evTypeFilter === typ ? "active" : ""}" data-ev-type="${esc(typ)}">${esc(typ)} (${cnt})</button>`,
						)
						.join("")}
				</div>
				<div class="panel">
					<div class="panel-head">
						<h2>Event Stream (newest first · click row for raw JSON)</h2>
						<span class="mono muted">Last seq #${state.lastEventSeq}</span>
					</div>
					<div class="panel-body flush">
						${
							ordered.length === 0
								? `<div class="empty-state" style="padding:14px;">No events match the current filter.</div>`
								: `<table class="data-table">
									<thead><tr><th style="width:68px">Seq</th><th style="width:82px">Offset</th><th style="width:170px">Type</th><th style="width:150px">Agent</th><th>Summary</th></tr></thead>
									<tbody>
										${ordered
											.map((ev) => {
												const expanded = state.expandedEventSeqs.has(ev.seq);
												const isErr = ev.type.includes("error") || ev.type.includes("failed") || Boolean(ev.data?.isError);
												return `
													<tr class="clickable" data-toggle-ev="${ev.seq}" style="${isErr ? "background:var(--err-bg)" : ""}">
														<td class="num muted">#${ev.seq}</td>
														<td class="num muted" title="${esc(fmtTime(ev.ts))}">${esc(fmtRelOffset(ev.ts))}</td>
														<td class="mono" style="font-weight:500">${esc(ev.type)}</td>
														<td>${agentButton(ev.nodeId)}</td>
														<td class="mono" style="font-size:11.5px;word-break:break-word">${esc(summarizeEvent(ev))}</td>
													</tr>
													${
														expanded
															? `<tr><td colspan="5" style="padding:0"><pre class="ev-row-detail">${esc(JSON.stringify(ev.data, null, 2))}</pre></td></tr>`
															: ""
													}
												`;
											})
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;
		}

		/** @param {RunDetail} detail */
		function buildTelemetryWorkHtml(detail) {
			const findingsHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Findings &amp; Trust Reviews</h2>
						<span class="num muted">${detail.findings.length} findings</span>
					</div>
					<div class="panel-body flush">
						${
							detail.findings.length === 0
								? `<div class="empty-state" style="padding:14px;">No findings reported yet.</div>`
								: `<table class="data-table">
									<thead><tr><th>Finding</th><th>Status</th><th class="r">Score</th><th>Author</th><th>Level</th><th>Claim &amp; Reviews</th></tr></thead>
									<tbody>
										${detail.findings
											.map((f) => {
												const isNom = f.id === detail.run.nominatedFindingId;
												const score = typeof f.score === "number" ? f.score : f.submissions?.at(-1)?.score;
												const rounds = (f.rounds || [])
													.map(
														(r) =>
															`<div class="muted" style="font-size:11.5px;margin-top:4px;">r${r.round} ${statusBadge(r.verdict)} ${esc(r.reviewerDriverId || r.reviewerAgentId)}${r.lens ? ` (${esc(r.lens)})` : ""}: ${esc(r.message.slice(0, 140))}</div>`,
													)
													.join("");
												return `<tr>
													<td class="mono">${esc(f.id.slice(-10))}${isNom ? `<div><span class="st st-accepted">nominated</span></div>` : ""}</td>
													<td>${statusBadge(f.status)}</td>
													<td class="r num" style="font-weight:600">${typeof score === "number" ? score.toFixed(4) : "—"}</td>
													<td>${agentButton(f.authorAgentId)}</td>
													<td class="mono muted">${esc(f.level)}</td>
													<td>
														<div style="font-weight:500">${esc(f.claim)}</div>
														${f.summary ? `<div class="sec" style="font-size:12px;margin-top:2px;">${esc(f.summary.slice(0, 220))}</div>` : ""}
														${rounds}
													</td>
												</tr>`;
											})
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			const tasksHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Tasks &amp; Leases</h2>
						<span class="num muted">${detail.tasks.length} tasks</span>
					</div>
					<div class="panel-body flush">
						${
							detail.tasks.length === 0
								? `<div class="empty-state" style="padding:14px;">No tasks created in this run.</div>`
								: `<table class="data-table">
									<thead><tr><th>Task</th><th>Status</th><th>Owner</th><th>Depends On</th><th>Title &amp; Result</th></tr></thead>
									<tbody>
										${detail.tasks
											.map(
												(tk) => `<tr>
													<td class="mono muted">${esc(tk.id.slice(-8))}</td>
													<td>${statusBadge(tk.status)}</td>
													<td>${agentButton(tk.leaseOwner || tk.completedBy)}</td>
													<td class="mono muted">${esc(tk.dependsOn.join(", ") || "—")}</td>
													<td><strong>${esc(tk.title)}</strong>${tk.result ? `<div class="sec" style="font-size:12px">${esc(tk.result.slice(0, 180))}</div>` : ""}</td>
												</tr>`,
											)
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			const jobsHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Scheduler Jobs</h2>
						<span class="num muted">${detail.jobs.length} jobs</span>
					</div>
					<div class="panel-body flush">
						${
							detail.jobs.length === 0
								? `<div class="empty-state" style="padding:14px;">No scheduler jobs submitted in this run.</div>`
								: `<table class="data-table">
									<thead><tr><th>Job</th><th>Pool</th><th>Status</th><th>Agent</th><th class="r">Duration</th><th>Command / Label</th></tr></thead>
									<tbody>
										${detail.jobs
											.map(
												(j) => `<tr>
													<td class="mono muted">${esc(j.id.slice(-8))}</td>
													<td class="mono">${esc(j.spec.pool)}</td>
													<td>${statusBadge(j.status)}</td>
													<td>${agentButton(j.nodeId)}</td>
													<td class="r num">${j.receipt?.durationMs ? fmtDuration(j.receipt.durationMs) : j.finishedAt && j.startedAt ? fmtDuration(j.finishedAt - j.startedAt) : "—"}</td>
													<td class="mono" style="font-size:11.5px">${esc(j.spec.label || j.spec.command.slice(0, 100))}</td>
												</tr>`,
											)
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			return findingsHtml + tasksHtml + jobsHtml;
		}

		/** @param {RunDetail} detail */
		function buildTelemetrySystemsHtml(detail) {
			const t = detail.telemetry;
			const timingAndToolsHtml = `
				<div class="grid-2">
					<div class="panel">
						<div class="panel-head">
							<h2>Timing &amp; Concurrency</h2>
							<span class="num muted">Wall ${fmtDuration(t.timing.wallMs)}</span>
						</div>
						<div class="panel-body flush">
							<table class="data-table">
								<tbody>
									<tr><td>Active run clock</td><td class="r num">${fmtDuration(t.timing.activeMs)}</td></tr>
									<tr><td>Total worker compute</td><td class="r num">${fmtDuration(t.timing.workerComputeMs)}</td></tr>
									<tr><td>Effective parallelism</td><td class="r num">${t.timing.activeMs > 0 ? `${(t.timing.workerComputeMs / t.timing.activeMs).toFixed(2)}x` : "—"}</td></tr>
									<tr><td>Provider / quota wait</td><td class="r num">${fmtDuration(t.timing.providerWaitMs)}</td></tr>
									<tr><td>Parked wait (directors/parents)</td><td class="r num">${fmtDuration(t.timing.parkedWaitMs)}</td></tr>
									<tr><td>Tool calls / MCP / Errors</td><td class="r num">${t.toolStats.totalCalls} / ${t.toolStats.mcpCalls} / ${t.toolStats.errors}</td></tr>
								</tbody>
							</table>
						</div>
					</div>
					<div class="panel">
						<div class="panel-head">
							<h2>Tool Call Telemetry</h2>
							<span class="num muted">${t.toolStats.totalCalls} calls · ${t.toolStats.errors} errors</span>
						</div>
						<div class="panel-body flush">
							${
								t.toolStats.topTools.length === 0
									? `<div class="empty-state" style="padding:14px;">No tool calls recorded yet.</div>`
									: `<table class="data-table">
										<thead><tr><th>Tool</th><th class="r">Calls</th><th class="r">Errors</th><th class="r">Err %</th><th class="r">Avg Lat</th></tr></thead>
										<tbody>
											${t.toolStats.topTools
												.map(
													(tool) => `<tr>
														<td class="mono">${esc(tool.tool)}</td>
														<td class="r num">${tool.calls}</td>
														<td class="r num" style="${tool.errors > 0 ? "color:var(--err);font-weight:600" : ""}">${tool.errors}</td>
														<td class="r num">${fmtPct(tool.calls > 0 ? tool.errors / tool.calls : 0)}</td>
														<td class="r num">${tool.avgDurationMs !== null ? fmtDuration(tool.avgDurationMs) : "—"}</td>
													</tr>`,
												)
												.join("")}
										</tbody>
									</table>`
							}
						</div>
					</div>
				</div>
			`;

			const b = detail.latestBound;
			const boundHtml = b
				? `
					<div class="panel">
						<div class="panel-head">
							<h2>Roofline Bound Estimate</h2>
							<span class="mono muted">${esc(String(b.metricName || "metric"))}</span>
						</div>
						<div class="panel-body">
							<div class="kv-grid">
								<span class="kv-k">Hard ceiling</span><span class="kv-v num">${esc(String(b.hardCeiling ?? "—"))} ${b.isProvenHard ? "(proven)" : ""}</span>
								<span class="kv-k">Paradigm ceiling</span><span class="kv-v num">${esc(String(b.paradigmCeiling ?? b.estimatedCeiling ?? "—"))}</span>
								<span class="kv-k">Bottleneck</span><span class="kv-v">${esc(String(b.activeBottleneck || "—"))}</span>
								<span class="kv-k">Confidence</span><span class="kv-v num">${typeof b.confidence === "number" ? fmtPct(b.confidence) : "—"}</span>
							</div>
						</div>
					</div>
				`
				: "";

			const quotaEventsHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Quota Retries, Cooldowns &amp; Physics Governor Log</h2>
						<span class="num muted">${t.quotaEvents.length} events</span>
					</div>
					<div class="panel-body flush">
						${
							t.quotaEvents.length === 0
								? `<div class="empty-state" style="padding:14px;">No quota retries, cooldowns, or governor scaling events in this run.</div>`
								: `<table class="data-table">
									<thead><tr><th>Seq</th><th>Offset</th><th>Type</th><th>Driver</th><th>Detail</th></tr></thead>
									<tbody>
										${[...t.quotaEvents]
											.reverse()
											.slice(0, 40)
											.map(
												(q) => `<tr>
													<td class="num muted">#${q.seq}</td>
													<td class="num muted">${esc(fmtRelOffset(q.ts))}</td>
													<td class="mono">${esc(q.type)}</td>
													<td class="mono">${esc(q.driverId || "—")}</td>
													<td>${esc(q.detail)}</td>
												</tr>`,
											)
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			const milestones = [...t.milestones].reverse().slice(0, 40);
			const milestoneHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Run Milestones, Phases &amp; Handoffs</h2>
						<span class="num muted">${t.milestones.length} recorded</span>
					</div>
					<div class="panel-body flush">
						${
							milestones.length === 0
								? `<div class="empty-state" style="padding:14px;">No phase changes, family launches, handoffs, or checkpoints recorded yet.</div>`
								: `<table class="data-table">
									<thead><tr><th>Seq</th><th>Offset</th><th>Type</th><th>Agent</th><th>Summary</th></tr></thead>
									<tbody>
										${milestones
											.map(
												(m) => `<tr>
													<td class="num muted">#${m.seq}</td>
													<td class="num muted">${esc(fmtRelOffset(m.ts))}</td>
													<td class="mono">${esc(m.type)}</td>
													<td>${agentButton(m.nodeId)}</td>
													<td>${esc(m.summary)}</td>
												</tr>`,
											)
											.join("")}
									</tbody>
								</table>`
						}
					</div>
				</div>
			`;

			return timingAndToolsHtml + boundHtml + quotaEventsHtml + milestoneHtml;
		}

		/** @param {RunDetail} detail */
		function buildTelemetryReportsHtml(detail) {
			const goalHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Goal &amp; Run Summary</h2>
						<span class="mono muted">${esc(detail.run.id)}</span>
					</div>
					<div class="panel-body">
						<div style="white-space:pre-wrap;margin-bottom:6px;">${renderLightMarkdown(detail.run.goal.text || detail.run.goal.title)}</div>
						${detail.run.goal.rubric ? `<div class="sec" style="font-size:12px;margin-top:8px;"><strong>Rubric:</strong> ${renderLightMarkdown(detail.run.goal.rubric)}</div>` : ""}
						${detail.run.statusReason ? `<div class="sec" style="font-size:12px;margin-top:8px;white-space:pre-wrap;"><strong>Outcome:</strong> ${renderLightMarkdown(detail.run.statusReason)}</div>` : ""}
					</div>
				</div>
			`;

			const reportsAndBriefs = [
				...detail.reports.map((r) => ({ title: `${r.title} (${r.kind})`, meta: fmtTime(r.createdAt), markdown: r.markdown })),
				...state.briefs.map((b) => ({ title: `Checkpoint Brief: ${b.name}`, meta: b.path, markdown: b.markdown })),
			];

			const reportsHtml = `
				<div class="panel">
					<div class="panel-head">
						<h2>Reports &amp; Checkpoint Briefs</h2>
						<span class="num muted">${reportsAndBriefs.length} documents</span>
					</div>
					<div class="panel-body">
						${
							reportsAndBriefs.length === 0
								? `<div class="muted">No reports or checkpoint briefs written yet.</div>`
								: reportsAndBriefs
										.map(
											(doc) => `
												<div style="margin-bottom:14px;">
													<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:4px;">
														<strong>${esc(doc.title)}</strong>
														<span class="mono muted" style="font-size:11px">${esc(doc.meta)}</span>
													</div>
													<pre class="code-block" style="max-height:420px;overflow-y:auto;">${esc(doc.markdown)}</pre>
												</div>
											`,
										)
										.join("")
						}
					</div>
				</div>
			`;

			return goalHtml + reportsHtml;
		}

		// =========================================================================
		// TAB 5: EVAL OBSERVATORY (FULL-SCREEN EMBEDDED /evals)
		// =========================================================================

		/** @param {HTMLElement} container */
		function renderEvalsTab(container) {
			container.innerHTML = `
				<div class="evals-bar">
					<div style="display:flex;align-items:center;gap:10px;">
						<strong style="font-size:13px;">Eval Observatory</strong>
						<span class="muted" style="font-size:12px;">Cross-generation benchmark ledger &amp; trajectory plots</span>
					</div>
					<div style="display:flex;align-items:center;gap:6px;">
						<button id="btn-evals-reload" class="btn btn-sm">Reload</button>
						<a href="/evals" target="_blank" rel="noopener" class="btn btn-sm">Open in new tab ↗</a>
					</div>
				</div>
				<iframe id="evals-iframe" class="evals-frame" src="/evals" title="Eval Observatory"></iframe>
			`;
			document.getElementById("btn-evals-reload")?.addEventListener("click", () => {
				const fr = /** @type {HTMLIFrameElement | null} */ (document.getElementById("evals-iframe"));
				if (fr) fr.src = `/evals?t=${Date.now()}`;
			});
		}

		// =========================================================================
		// RIGHT DUAL INSPECTOR DRAWER (AGENT NODE OR SUBTREE / FAMILY)
		// =========================================================================

		function renderInspector() {
			const titleEl = document.getElementById("inspector-title");
			const subEl = document.getElementById("inspector-sub");
			const bodyEl = document.getElementById("inspector-body");
			const backBtn = document.getElementById("btn-inspector-back");
			if (!bodyEl || !state.detail) return;

			if (state.inspectorMode === "subtree" && state.inspectorSubtreeId) {
				if (backBtn) backBtn.style.display = "none";
				renderSubtreeInspector(titleEl, subEl, bodyEl, state.detail, state.inspectorSubtreeId);
				return;
			}

			if (state.inspectorMode === "agent" && state.selectedAgentId) {
				if (backBtn) {
					backBtn.style.display = state.inspectorReturnSubtreeId ? "inline-flex" : "none";
				}
				renderAgentInspector(titleEl, subEl, bodyEl, state.detail, state.selectedAgentId);
			}
		}

		/**
		 * @param {HTMLElement | null} titleEl
		 * @param {HTMLElement | null} subEl
		 * @param {HTMLElement} bodyEl
		 * @param {RunDetail} detail
		 * @param {string} subtreeId
		 */
		function renderSubtreeInspector(titleEl, subEl, bodyEl, detail, subtreeId) {
			const t = detail.telemetry;
			const fam = t.families.find((f) => f.id === subtreeId);
			if (!fam) {
				bodyEl.innerHTML = `<div class="muted">Subtree not found in current run.</div>`;
				return;
			}
			const grandTok = Math.max(1, t.spendBreakdown.grandTotalTokens);
			const shareOfSwarm = fam.tokens / grandTok;
			const famAgents = fam.agentIds
				.map((id) => detail.agents.find((a) => a.id === id))
				.filter((x) => Boolean(x));
			const famFindings = detail.findings.filter(
				(f) => (detail.agents.find((a) => a.id === f.authorAgentId)?.subtreeId || "root") === fam.id,
			);

			if (titleEl) titleEl.textContent = `Subtree: ${fam.name}`;
			if (subEl) {
				subEl.innerHTML = `${statusBadge(fam.status)} <span class="mono">r/${esc(fam.channel)}${fam.nicheTag ? ` · ${esc(fam.nicheTag)}` : ""}</span>`;
			}

			const sumParts = Math.max(1, fam.inputTokens + fam.cachedTokens + fam.outputTokens + fam.reasoningTokens);
			const pct = (/** @type {number} */ v) => ((v / sumParts) * 100).toFixed(1);

			bodyEl.innerHTML = `
				<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;">
					<button class="btn btn-primary btn-sm" id="btn-inspect-open-board" style="flex:1;min-width:0;justify-content:center;">Open Board →</button>
					<button class="btn btn-sm" id="btn-inspect-clear-filter">Show All</button>
				</div>

				<div class="doing-box ${fam.runningAgents > 0 ? "live" : ""}">
					<div style="font-weight:600;margin-bottom:3px;">
						${fam.runningAgents > 0 ? `Active Now (${fam.runningAgents} running)` : "Subtree Activity"}
					</div>
					<div class="mono sec" style="font-size:11.5px;margin-bottom:4px;">
						${fam.runningAgents} running · ${fam.doneAgents} done${fam.parkedAgents > 0 ? ` · ${fam.parkedAgents} parked` : ""} · ${fam.failedAgents} stopped/failed
					</div>
					<div class="mono" style="font-size:11.5px;word-break:break-word;">
						${esc(fam.activeWorkPreview || "No active tool calls recorded.")}
					</div>
				</div>

				<div class="section-title">Subtree Spend <span class="num">${fmtPct(shareOfSwarm)} of swarm</span></div>
				<div class="bar-track" style="height:10px;margin-bottom:8px;">
					<div class="bar-seg seg-input" style="width:${pct(fam.inputTokens)}%" title="Input: ${fmtTokens(fam.inputTokens)}"></div>
					<div class="bar-seg seg-cached" style="width:${pct(fam.cachedTokens)}%" title="Cached: ${fmtTokens(fam.cachedTokens)}"></div>
					<div class="bar-seg seg-output" style="width:${pct(fam.outputTokens)}%" title="Output: ${fmtTokens(fam.outputTokens)}"></div>
					<div class="bar-seg seg-reasoning" style="width:${pct(fam.reasoningTokens)}%" title="Reasoning: ${fmtTokens(fam.reasoningTokens)}"></div>
				</div>
				<div class="kv-grid">
					<span class="kv-k">Total Tokens</span><span class="kv-v num" style="font-weight:600">${fmtTokens(fam.tokens)} (${fmtPct(shareOfSwarm)})</span>
					<span class="kv-k">Spend (USD)</span><span class="kv-v num" style="font-weight:600">${fmtUsd(fam.usd)} · ${fam.turns} turns</span>
					<span class="kv-k">Breakdown</span><span class="kv-v num">in ${fmtTokens(fam.inputTokens)} · cache ${fmtTokens(fam.cachedTokens)} · out ${fmtTokens(fam.outputTokens)}</span>
					<span class="kv-k">Exec / Best</span><span class="kv-v num">${fmtDuration(fam.execMs)} · best ${fam.bestScore !== null ? fam.bestScore.toFixed(4) : "—"}</span>
					<span class="kv-k">Board / Findings</span><span class="kv-v num">${fam.postCount} posts · ${fam.acceptedFindings}/${fam.findingCount} accepted</span>
					${fam.directorAgentId ? `<span class="kv-k">Director</span><span class="kv-v">${agentButton(fam.directorAgentId)}</span>` : ""}
				</div>

				${
					fam.hypothesis || fam.latestSummary || fam.pruneReason
						? `<div class="section-title">Summary &amp; Hypothesis</div>
							${fam.hypothesis ? `<div style="font-size:12px;margin-bottom:6px;"><strong>Hypothesis:</strong> ${esc(fam.hypothesis)}</div>` : ""}
							${fam.latestSummary && fam.latestSummary !== fam.hypothesis ? `<div style="white-space:pre-wrap;font-size:12px;margin-bottom:6px;">${esc(fam.latestSummary)}</div>` : ""}
							${fam.pruneReason ? `<div style="color:var(--err);font-size:12px;"><strong>Pruned:</strong> ${esc(fam.pruneReason)}</div>` : ""}`
						: ""
				}

				<div class="section-title">Agents in Subtree (${famAgents.length})</div>
				${
					famAgents.length === 0
						? `<div class="muted" style="font-size:12px;">No agents in this subtree.</div>`
						: famAgents
								.map((a) => {
									if (!a) return "";
									const s = t.byAgent[a.id];
									const act = s?.lastTool ? `${s.lastTool}${s.lastToolArgs ? ` · ${s.lastToolArgs.slice(0, 42)}` : ""}` : (s?.lastEventSummary || a.statusReason || "—");
									return `<div class="activity-item" style="cursor:pointer;" data-drill-agent="${esc(a.id)}">
										<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
											<span class="mono" style="font-weight:600;color:var(--accent)">${esc(a.handle)}</span>
											<span>${statusBadge(a.status)} <span class="num" style="margin-left:4px;">${fmtTokens(s?.tokens || 0)}</span></span>
										</div>
										<div class="mono muted" style="font-size:11px;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(a.role)} · ${esc(a.driverId)} · ${esc(act)}</div>
									</div>`;
								})
								.join("")
				}

				<div class="section-title">Channel Posts (r/${esc(fam.channel)})</div>
				${(() => {
					const famPosts = detail.posts
						.filter((p) => {
							if (isDmPost(p)) return false;
							const authorSub = detail.agents.find((a) => a.id === p.authorAgentId)?.subtreeId || "root";
							return (p.subtreeId || authorSub) === fam.id || postChannelName(p) === fam.channel;
						})
						.slice(-6)
						.reverse();
					if (famPosts.length === 0) {
						return `<div class="muted" style="font-size:12px;">No public posts in r/${esc(fam.channel)} yet.</div>`;
					}
					return famPosts
						.map(
							(p) => `<div class="activity-item">
								<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
									<span class="mono muted" style="font-size:11px">u/${esc(p.authorHandle || agentHandle(p.authorAgentId))}${p.kind ? ` <span class="st st-kind-${esc(p.kind)}">${esc(p.kind)}</span>` : ""} · ${esc(fmtRelOffset(p.createdAt))}</span>
									<button class="ref-link" data-jump-board-post="${esc(p.id)}">open</button>
								</div>
								<div style="margin-top:2px;">${esc((p.summary || p.body).slice(0, 130))}</div>
							</div>`,
						)
						.join("");
				})()}

				<div class="section-title">Findings (${famFindings.length})</div>
				${
					famFindings.length === 0
						? `<div class="muted" style="font-size:12px;">No findings submitted by this subtree.</div>`
						: famFindings
								.map(
									(f) => `<div class="activity-item">${statusBadge(f.status)} <span class="num">${typeof f.score === "number" ? f.score.toFixed(3) : ""}</span> ${esc(f.claim)}</div>`,
								)
								.join("")
				}
			`;

			document.getElementById("btn-inspect-open-board")?.addEventListener("click", () => {
				state.boardScope = `subtree:${fam.id}`;
				state.boardActiveThreadId = null;
				switchTab("board");
			});
			document.getElementById("btn-inspect-clear-filter")?.addEventListener("click", () => {
				state.selectedFamilyId = null;
				closeInspector();
			});
			for (const row of bodyEl.querySelectorAll("[data-drill-agent]")) {
				row.addEventListener("click", () => {
					const aid = row.getAttribute("data-drill-agent");
					if (aid) void openAgentInspector(aid, fam.id);
				});
			}
		}

		/**
		 * @param {HTMLElement | null} titleEl
		 * @param {HTMLElement | null} subEl
		 * @param {HTMLElement} bodyEl
		 * @param {RunDetail} detail
		 * @param {string} agentId
		 */
		function renderAgentInspector(titleEl, subEl, bodyEl, detail, agentId) {
			const agent = detail.agents.find((a) => a.id === agentId);
			if (!agent) {
				bodyEl.innerHTML = `<div class="muted">Agent not found in current run.</div>`;
				return;
			}
			const t = detail.telemetry;
			const sum = t.byAgent[agent.id];
			const ad = state.agentDetail && state.agentDetail.agent.id === agent.id ? state.agentDetail : null;
			const grandTok = Math.max(1, t.spendBreakdown.grandTotalTokens);
			const agentShare = (sum?.tokens || 0) / grandTok;
			const isAux = sum?.spendGroup === "extracurricular";

			if (titleEl) titleEl.textContent = agent.handle;
			if (subEl) {
				subEl.innerHTML = `${statusBadge(agent.status)} <span class="mono">${esc(agent.role)} · ${esc(agent.driverId)}${agent.model ? `/${esc(agent.model)}` : ""}</span>${isAux ? ` <span class="st st-aux">${esc(spendSubcategoryLabel(sum.spendSubcategory))}</span>` : ""}`;
			}

			const liveSteer =
				detail.run.status === "running"
					? `
						<div style="display:flex;gap:6px;margin-bottom:12px;">
							<input id="agent-steer-input" class="input" style="flex:1" type="text" placeholder="Steer ${esc(agent.handle)}…" />
							<button id="btn-agent-steer" class="btn btn-primary btn-sm">Send</button>
						</div>
					`
					: "";

			const doingText = sum?.lastTool
				? `${sum.lastTool}${sum.lastToolArgs ? ` — ${sum.lastToolArgs}` : ""}`
				: (sum?.lastEventSummary || agent.statusReason || (agent.status === "running" ? "Running turn…" : `Finished (${agent.status})`));

			const sumParts = Math.max(1, (sum?.inputTokens || 0) + (sum?.cachedTokens || 0) + (sum?.cacheWriteTokens || 0) + (sum?.outputTokens || 0) + (sum?.reasoningTokens || 0));
			const pct = (/** @type {number} */ v) => ((v / sumParts) * 100).toFixed(1);
			const recentEvents = ad ? [...ad.events].reverse().slice(0, 60) : [];
			const famId = agent.subtreeId || "root";

			bodyEl.innerHTML = `
				${liveSteer}
				<div class="doing-box ${agent.status === "running" ? "live" : ""}">
					<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px;">
						<strong>${agent.status === "running" ? "Doing Now" : "Last Action"}</strong>
						<span class="num muted" style="font-size:11px;">${sum?.lastActivityAt ? esc(fmtRelOffset(sum.lastActivityAt)) : esc(fmtRelOffset(agent.updatedAt))}</span>
					</div>
					<div class="mono" style="font-size:11.5px;word-break:break-word;">${esc(doingText)}</div>
				</div>

				<div class="section-title">Agent Spend <span class="num">${fmtPct(agentShare)} of swarm</span></div>
				<div class="bar-track" style="height:10px;margin-bottom:8px;">
					<div class="bar-seg seg-input" style="width:${pct(sum?.inputTokens || 0)}%" title="Input: ${fmtTokens(sum?.inputTokens || 0)}"></div>
					<div class="bar-seg seg-cached" style="width:${pct(sum?.cachedTokens || 0)}%" title="Cached: ${fmtTokens(sum?.cachedTokens || 0)}"></div>
					<div class="bar-seg seg-cachewrite" style="width:${pct(sum?.cacheWriteTokens || 0)}%" title="Cache write: ${fmtTokens(sum?.cacheWriteTokens || 0)}"></div>
					<div class="bar-seg seg-output" style="width:${pct(sum?.outputTokens || 0)}%" title="Output: ${fmtTokens(sum?.outputTokens || 0)}"></div>
					<div class="bar-seg seg-reasoning" style="width:${pct(sum?.reasoningTokens || 0)}%" title="Reasoning: ${fmtTokens(sum?.reasoningTokens || 0)}"></div>
				</div>
				<div class="kv-grid">
					<span class="kv-k">Tokens</span><span class="kv-v num" style="font-weight:600">${fmtTokens(sum?.tokens || 0)} (in ${fmtTokens(sum?.inputTokens || 0)} · cache ${fmtTokens(sum?.cachedTokens || 0)} · out ${fmtTokens(sum?.outputTokens || 0)})</span>
					<span class="kv-k">USD / Cache</span><span class="kv-v num">${fmtUsd(sum?.usd || 0)} · cache ${fmtPct(sum?.cacheHitRate)} · ${sum?.turns ?? agent.turns} turns</span>
					<span class="kv-k">Category</span><span class="kv-v">${esc(spendSubcategoryLabel(sum?.spendSubcategory || "worker"))}</span>
					<span class="kv-k">Subtree</span><span class="kv-v"><button class="agent-link" data-open-subtree="${esc(famId)}">${esc(familyLabel(famId))}</button></span>
					<span class="kv-k">Parent</span><span class="kv-v">${agent.parentAgentId ? agentButton(agent.parentAgentId) : `<span class="muted">none (root)</span>`}</span>
					<span class="kv-k">Channel / Branch</span><span class="kv-v mono">r/${esc(agent.boardChannel || "swarm")} · ${esc(agent.branch || "—")}</span>
					<span class="kv-k">Timing</span><span class="kv-v num">exec ${fmtDuration(sum?.execMs || 0)} · wait ${fmtDuration(sum?.providerWaitMs || 0)} · parked ${fmtDuration(sum?.parkedWaitMs || 0)}</span>
					<span class="kv-k">Tools / Health</span><span class="kv-v num">${sum?.toolCalls || 0} calls (${sum?.toolErrors || 0} err) · ${sum?.compactions || 0} compact · ${sum?.handoffs || 0} handoff</span>
					${agent.statusReason ? `<span class="kv-k">Status reason</span><span class="kv-v">${esc(agent.statusReason)}</span>` : ""}
				</div>

				${agent.summary ? `<div class="section-title">Summary</div><div style="white-space:pre-wrap;font-size:12px;">${esc(agent.summary)}</div>` : ""}

				<div class="section-title">Findings (${ad ? ad.findings.length : "…"})</div>
				${
					!ad
						? `<div class="muted" style="font-size:12px;">Loading agent telemetry…</div>`
						: ad.findings.length === 0
							? `<div class="muted" style="font-size:12px;">None submitted.</div>`
							: ad.findings
									.map(
										(f) => `<div class="activity-item">${statusBadge(f.status)} <span class="num">${typeof f.score === "number" ? f.score.toFixed(3) : ""}</span> ${esc(f.claim)}</div>`,
									)
									.join("")
				}

				${(() => {
					const agentPublicPosts = ad ? ad.posts.filter((p) => !isDmPost(p)) : [];
					const agentDms = ad
						? [
								...(ad.dms || []),
								...ad.posts
									.filter((p) => isDmPost(p) && !(ad.dms || []).some((d) => d.id === p.id))
									.map((p) => ({
										id: p.id,
										conversationKey: [...new Set([p.authorAgentId, ...(p.toAgentIds || [])])].sort().join("::"),
										fromAgentId: p.authorAgentId,
										fromHandle: p.authorHandle,
										toAgentIds: p.toAgentIds || [],
										body: p.body,
										aboutPostId: p.aboutPostId,
										createdAt: p.createdAt,
									})),
							]
						: [];
					const agentSteers = (t.steers || []).filter((s) => s.targetAgentId === agent.id || s.fromAgentId === agent.id);
					return `
						<div class="section-title">Board Posts (${ad ? agentPublicPosts.length : "…"})</div>
						${
							!ad
								? `<div class="muted" style="font-size:12px;">Loading…</div>`
								: agentPublicPosts.length === 0
									? `<div class="muted" style="font-size:12px;">No public board posts authored or received.</div>`
									: agentPublicPosts
											.slice(-10)
											.reverse()
											.map(
												(p) => `<div class="activity-item">
													<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
														<span class="mono muted" style="font-size:11px">r/${esc(postChannelName(p))}${p.kind ? ` <span class="st st-kind-${esc(p.kind)}">${esc(p.kind)}</span>` : ""} · #${esc(p.topic)} · ${esc(fmtRelOffset(p.createdAt))}</span>
														<button class="ref-link" data-jump-board-post="${esc(p.id)}">open in board</button>
													</div>
													<div style="margin-top:2px;">${esc((p.summary || p.body).slice(0, 140))}</div>
												</div>`,
											)
											.join("")
						}

						<div class="section-title">Direct Messages (${ad ? agentDms.length : "…"})</div>
						${
							!ad
								? `<div class="muted" style="font-size:12px;">Loading…</div>`
								: agentDms.length === 0
									? `<div class="muted" style="font-size:12px;">No private DMs.</div>`
									: agentDms
											.slice(-8)
											.reverse()
											.map((d) => {
												const dir = d.fromAgentId === agent.id
													? `→ ${d.toAgentIds.map((id) => `@${agentHandle(id)}`).join(", ")}`
													: `← @${d.fromHandle || agentHandle(d.fromAgentId)}`;
												return `<div class="activity-item">
													<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
														<span class="mono muted" style="font-size:11px">${esc(dir)} · ${esc(fmtRelOffset(d.createdAt))}</span>
														<button class="ref-link" data-jump-dm-conv="${esc(d.conversationKey)}">open DM</button>
													</div>
													<div style="margin-top:2px;">${esc(d.body.slice(0, 140))}</div>
												</div>`;
											})
											.join("")
						}

						<div class="section-title">Live OS Steers (${agentSteers.length})</div>
						${
							agentSteers.length === 0
								? `<div class="muted" style="font-size:12px;">No live OS steers sent or received.</div>`
								: agentSteers
										.slice(-8)
										.reverse()
										.map((s) => {
											const dir = s.targetAgentId === agent.id
												? `← @${s.fromHandle || agentHandle(s.fromAgentId)}`
												: `→ @${s.targetHandle || agentHandle(s.targetAgentId)}`;
											return `<div class="activity-item">
												<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
													<span class="mono muted" style="font-size:11px"><span class="st st-aux">${esc(s.steerType)}</span> ${esc(dir)} · ${esc(fmtRelOffset(s.ts))}</span>
													${s.sourcePostId ? `<button class="ref-link" data-jump-board-post="${esc(s.sourcePostId)}">source post</button>` : ""}
												</div>
												<div style="margin-top:2px;">${esc(s.body.slice(0, 140))}</div>
											</div>`;
										})
										.join("")
						}
					`;
				})()}

				<div class="section-title">Recent Activity (${ad ? `${recentEvents.length} of ${ad.totalEvents}` : "…"})</div>
				${
					!ad
						? `<div class="muted" style="font-size:12px;">Loading event log…</div>`
						: recentEvents.length === 0
							? `<div class="muted" style="font-size:12px;">No agent events recorded.</div>`
							: recentEvents
									.map(
										(ev) => `<div class="activity-item">
											<div style="display:flex;justify-content:space-between;gap:6px;">
												<span class="mono" style="font-weight:500">${esc(ev.type)}</span>
												<span class="num muted" style="font-size:11px">#${ev.seq} · ${esc(fmtRelOffset(ev.ts))}</span>
											</div>
											<div class="mono sec" style="font-size:11.5px;word-break:break-word;margin-top:2px;">${esc(summarizeEvent(ev))}</div>
										</div>`,
									)
									.join("")
				}
			`;

			document.getElementById("btn-agent-steer")?.addEventListener("click", () => {
				const inp = /** @type {HTMLInputElement | null} */ (document.getElementById("agent-steer-input"));
				const text = inp?.value.trim() || "";
				if (!text) return;
				void sendControlCommand({ type: "steer", message: text, targetAgentId: agent.id, scope: "live_workers" });
				if (inp) inp.value = "";
			});
		}

		// =========================================================================
		// GLOBAL EVENT DELEGATION & BOOTSTRAP
		// =========================================================================

		document.addEventListener("click", (e) => {
			const target = /** @type {HTMLElement | null} */ (e.target);
			if (!target) return;

			const jumpPostBtn = target.closest("[data-jump-board-post]");
			if (jumpPostBtn) {
				const pid = jumpPostBtn.getAttribute("data-jump-board-post");
				if (pid) {
					state.boardScope = "all";
					state.boardActiveThreadId = pid;
					switchTab("board");
				}
				return;
			}

			const jumpDmConvBtn = target.closest("[data-jump-dm-conv]");
			if (jumpDmConvBtn) {
				const key = jumpDmConvBtn.getAttribute("data-jump-dm-conv");
				if (key) {
					state.boardScope = "__dm__";
					state.boardAuthor = "all";
					state.boardActiveThreadId = null;
					state.boardActiveDmKey = key;
					switchTab("board");
				}
				return;
			}

			const jumpDmUserBtn = target.closest("[data-jump-dm-user]");
			if (jumpDmUserBtn) {
				const uid = jumpDmUserBtn.getAttribute("data-jump-dm-user");
				if (uid) {
					state.boardScope = "__dm__";
					state.boardAuthor = uid;
					state.boardActiveThreadId = null;
					state.boardActiveDmKey = null;
					switchTab("board");
				}
				return;
			}

			const jumpAgentPostsBtn = target.closest("[data-jump-agent-posts]");
			if (jumpAgentPostsBtn) {
				const uid = jumpAgentPostsBtn.getAttribute("data-jump-agent-posts");
				if (uid) {
					state.boardScope = "all";
					state.boardAuthor = uid;
					state.boardActiveThreadId = null;
					switchTab("board");
				}
				return;
			}

			const openSubBtn = target.closest("[data-open-subtree]");
			if (openSubBtn) {
				e.stopPropagation();
				const sid = openSubBtn.getAttribute("data-open-subtree");
				if (sid) openSubtreeInspector(sid);
				return;
			}

			const agentEl = target.closest("[data-open-agent]");
			if (agentEl) {
				const aid = agentEl.getAttribute("data-open-agent");
				if (aid) void openAgentInspector(aid);
				return;
			}

			const tabBtn = target.closest("[data-tab]");
			if (tabBtn) {
				const tab = tabBtn.getAttribute("data-tab");
				if (tab === "topology" || tab === "board" || tab === "spend" || tab === "telemetry" || tab === "evals") {
					switchTab(tab);
				}
			}
		});

		document.getElementById("btn-close-inspector")?.addEventListener("click", () => closeInspector());
		document.getElementById("btn-inspector-back")?.addEventListener("click", () => {
			if (state.inspectorReturnSubtreeId) {
				openSubtreeInspector(state.inspectorReturnSubtreeId);
			}
		});

		document.getElementById("btn-pause-resume")?.addEventListener("click", () => {
			const isPaused = state.detail?.controlState === "paused";
			void sendControlCommand(isPaused ? { type: "resume" } : { type: "pause", reason: "Paused from dashboard" });
		});
		document.getElementById("btn-steer-toggle")?.addEventListener("click", () => {
			document.getElementById("steer-bar")?.classList.toggle("open");
			document.getElementById("steer-input")?.focus();
		});
		document.getElementById("btn-steer-cancel")?.addEventListener("click", () => {
			document.getElementById("steer-bar")?.classList.remove("open");
		});
		document.getElementById("btn-steer-send")?.addEventListener("click", () => {
			const inp = /** @type {HTMLInputElement | null} */ (document.getElementById("steer-input"));
			const scopeEl = /** @type {HTMLSelectElement | null} */ (document.getElementById("steer-scope"));
			const msg = inp?.value.trim() || "";
			if (!msg) return;
			void sendControlCommand({ type: "steer", message: msg, scope: scopeEl?.value || "both" });
			if (inp) inp.value = "";
			document.getElementById("steer-bar")?.classList.remove("open");
		});
		document.getElementById("btn-coalesce")?.addEventListener("click", () => {
			if (window.confirm("Coalesce this run and ship the best verified deliverable?")) {
				void sendControlCommand({ type: "coalesce", reason: "Coalesced from dashboard" });
			}
		});

		void fetchRuns();
		window.setInterval(() => {
			void fetchRuns();
			if (state.selectedRunId && state.detail?.run.status === "running") {
				void selectRun(state.selectedRunId, true);
			}
		}, 5000);
