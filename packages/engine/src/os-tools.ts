import {
	assertNever,
	type BoardPushMode,
	type BoardService,
	type BoundOverride,
	type EventBus,
	type FileArtifactStore,
	type GitWorktreeManager,
	type IncomingAgentEnvelope,
	newId,
	type ReasoningEffort,
	type Role,
	type RunControlStatus,
	type SpawnWorkerRequest,
	type SteerType,
	type Store,
	type TaskRecord,
	type ToolDefinition,
	type ToolScope,
	type TopologyOutcome,
	type WorkerHandle,
} from "@one-piece/core";
import { createFrozenDispatcherTool } from "@one-piece/mcp-bus";
import { type SwarmRedditService, swarmRedditTools } from "@one-piece/module-reddit";
import type { LocalSecretBroker } from "@one-piece/module-secrets";
import { spillLargeOutput, workspaceTools } from "@one-piece/module-workspace";
import { type Scheduler, schedulerTools } from "@one-piece/scheduler";
import { createCodeModeTool } from "./codemode.ts";
import type { SpawnedChildOutcome } from "./os.ts";
import type { PushFeedController } from "./push-feed.ts";
import { type FileSkillRegistry, loadSkillTool } from "./skills.ts";
import { TOPOLOGY_NAMES, type TopologyName } from "./topologies/index.ts";
import type { TrustLayer } from "./trust.ts";

const DEFAULT_LEASE_MS = 180_000;

export interface SpawnedChildEntry {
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

export interface ActiveHandleEntry {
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

export interface OsToolContext {
	readonly runId: string;
	readonly runDir: string;
	readonly bus: EventBus;
	readonly store: Store;
	readonly worktrees: GitWorktreeManager;
	readonly artifacts: FileArtifactStore;
	readonly reddit: SwarmRedditService;
	readonly board: BoardService;
	readonly scheduler: Scheduler;
	readonly secrets: LocalSecretBroker;
	readonly trust: TrustLayer;
	readonly skills: FileSkillRegistry;
	readonly dmsMode?: "none" | "read-write";
	readonly boardPushMode: BoardPushMode;
	readonly pushFeed?: PushFeedController;
	readonly networkOffWorkers: boolean;
	readonly allowDockerSocket: boolean;
	readonly runDeniedReadPaths: readonly string[];
	readonly workAbort: AbortController;
	readonly closeoutSignal: AbortSignal;
	readonly spawnedChildren: Map<string, SpawnedChildEntry>;
	readonly activeHandles: Map<string, ActiveHandleEntry>;
	readonly recentToolsByAgent: Map<string, Array<{ ts: number; tool: string; isError?: boolean }>>;
	hasNonDefaultComputePools(): boolean;
	isInCloseoutReserve(): boolean;
	readyTasks(): TaskRecord[];
	createTask(input: {
		title: string;
		description: string;
		role?: Role;
		dependsOn?: string[];
		ownedPaths?: string[];
		acceptanceCriteria?: string[];
		priority?: number;
		createdBy: string;
	}): TaskRecord;
	nominate(findingId: string, revision?: number, auto?: boolean): void;
	spawnWorker(req: SpawnWorkerRequest): Promise<WorkerHandle>;
	deliverSteer(fromAgentId: string, targetAgentId: string, opts: { steerType: SteerType; body: string; sourcePostId?: string }): string;
	waitForIncomingMessage(agentId: string, signal?: AbortSignal): Promise<IncomingAgentEnvelope[]>;
	withParkedWait<T>(agentId: string, fn: () => Promise<T>): Promise<T>;
	pollControl(): { readonly state: RunControlStatus; readonly newSteeringNotes: readonly string[]; readonly boundOverride?: BoundOverride };
	waitIfPaused(signal?: AbortSignal): Promise<"running" | "coalescing" | "aborted">;
	resolveAllowedSpawnTopologies(explicit?: readonly string[]): readonly TopologyName[];
	runSubTopology(req: {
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
	}): Promise<TopologyOutcome & { bestBranch?: string; bestScore?: number; subtreeId?: string }>;
}

/**
 * Build the role- and scope-filtered MCP tool catalog exposed to a worker or planner.
 */
export function buildDefaultToolsFor(os: OsToolContext, role: Role, opts: ToolScope = {}): ToolDefinition[] {
	const tools: ToolDefinition[] = [];
	const boardMode = opts.board ?? "read-write";
	const dmsMode = os.dmsMode ?? opts.dms ?? (boardMode === "read-write" && !opts.readOnly ? "read-write" : "none");
	const includeUsers = opts.users ?? boardMode !== "none";
	tools.push(
		...swarmRedditTools(os.reddit, {
			boardMode,
			dmsMode,
			includeUsers,
			...(os.pushFeed ? { feedProvider: os.pushFeed } : {}),
			resolveHandle: (id: string) => os.store.get("agents", id)?.handle,
			resolveSubtree: (id: string) => opts.subtreeId ?? os.store.get("agents", id)?.subtreeId,
			defaultChannel: opts.defaultChannel,
			defaultVisibility: opts.defaultPostVisibility ?? (role === "worker" ? ("subtree" as const) : ("global" as const)),
			wrapWait: <T>(agentId: string, fn: () => Promise<T>) => os.withParkedWait(agentId, fn),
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
				const page = os.artifacts.read(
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
	if (schedulerMode === "always" || (schedulerMode === "auto" && os.hasNonDefaultComputePools())) {
		tools.push(...schedulerTools(os.scheduler, { artifacts: os.artifacts }));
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
						const ready = os.readyTasks();
						const target = typeof args.task_id === "string"
							? ready.find((t) => t.id === args.task_id)
							: ready[0];
						if (!target) return { text: "(no ready tasks available)" };
						const claim = os.store.claimTaskLease(os.runId, target.id, ctx.agentId, DEFAULT_LEASE_MS);
						if (!claim.claimed) return { text: claim.reason, isError: true };
						os.bus.emit(
							os.runId,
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
						const ok = os.store.releaseTaskLease(taskId, ctx.agentId, token, status, {
							result,
							findingId: typeof args.finding_id === "string" ? args.finding_id : undefined,
						});
						if (!ok) return { text: `Stale or invalid lease for task ${taskId} (token=${token})`, isError: true };
						os.bus.emit(os.runId, "task.status", { taskId, status, result }, ctx.agentId);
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
					const agent = os.store.get("agents", ctx.agentId);
					const finding = await os.trust.submitFinding(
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
						os.closeoutSignal,
					);
					if (finding.status === "accepted" && typeof args.board_post_id === "string" && args.board_post_id.trim()) {
						try {
							os.board.label(args.board_post_id.trim(), {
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
								os.reddit.board.react(rawPid.trim(), {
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
					os.nominate(String(args.finding_id ?? ""), typeof args.revision === "number" ? args.revision : undefined, false);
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
				const task = os.createTask({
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
					if (os.workAbort.signal.aborted || os.isInCloseoutReserve()) {
						return { text: "Cannot spawn new agents during closeout reserve or after abort.", isError: true };
					}
					const rawSpecs = Array.isArray(args.agents) ? args.agents : [];
					if (!rawSpecs.length) {
						return { text: "agents array must contain at least one agent spec.", isError: true };
					}
					const parentRecord = os.store.get("agents", ctx.agentId);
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
								cacheKeyPrefix: `${os.runId}:recursive-${childRole}`,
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
							const allowedChildTopos = os.resolveAllowedSpawnTopologies(opts.allowedSpawnTopologies);
							const childSubTopoHint =
								allowedChildTopos.length === 1 && allowedChildTopos[0] === "adaptive"
									? "or launch a recursive `adaptive` sub-topology via `spawn_topology(topology='adaptive', goal=...)` (which automatically chooses the best delegate topology for the sub-goal)."
									: allowedChildTopos.length === 1
										? `or launch a recursive \`${allowedChildTopos[0]}\` sub-topology via \`spawn_topology(topology='${allowedChildTopos[0]}', goal=...)\`.`
										: "or compose a nested sub-topology via `spawn_topology`.";
							const dmAllowed = os.dmsMode !== "none";
							const pushLedgerNote =
								os.boardPushMode === "push-ledger"
									? "Automatic Push-Ledger notifications are active: the OS periodically delivers unread `[Swarm Ledger Update]` digests of `@mentions`, replies to your threads, and new `#swarm`/`#team` posts. Avoid redundant empty `board_search` polls; react to pushed updates and use `board_visit(\"<id>\")` when you need full details."
									: os.boardPushMode === "jev-feed"
										? "Personalized Jev Swarm Feed (`board_feed`) is active: the OS scores new board posts for relevance to your active work and queues only pertinent items into your personal pop-on-read feed. Urgent blockers/`@mentions` are pushed immediately, and you will be nudged when relevant updates accumulate. Call `board_feed()` to pop & read your curated feed, avoid redundant empty `board_search` polls, and use `board_visit(\"<id>\")` for full thread details."
										: undefined;
							const child = childRole === "planner"
								? await os.spawnWorker({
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
								: await os.spawnWorker({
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
							const entry = os.spawnedChildren.get(childIdPlaceholder);
							if (entry && resolvedAgentId !== childIdPlaceholder) {
								entry.agentId = resolvedAgentId;
								os.spawnedChildren.set(resolvedAgentId, entry);
								os.spawnedChildren.delete(childIdPlaceholder);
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
								const pulse = os.board.digest(os.runId, { subtreeId: childSubtree });
								const pathHint = ownedPaths.length ? `\nOwned paths: ${ownedPaths.join(", ")}` : "";
								const steerHint = queuedSteers.length
									? `\n\nParent steering updates received before start:\n${queuedSteers.map((s) => `- ${s}`).join("\n")}`
									: "";
								const fullPrompt = `${pulse}\n\n${childPrompt}${pathHint}${steerHint}`;
								const combined = AbortSignal.any([os.workAbort.signal, childAbort.signal]);
								const turnRes = await child.runTurn(fullPrompt, { signal: combined });
								const wipSha = turnRes.workspaceSnapshot?.wipSha ?? os.worktrees.commitWip(child.workspace, `${child.agent.handle}: child work`);
								const headSha = turnRes.workspaceSnapshot?.headSha ?? os.worktrees.headSha(child.workspace);
								const bestChildFinding = os.store
									.list("findings", { runId: os.runId })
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

						os.spawnedChildren.set(childIdPlaceholder, {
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
										os.deliverSteer(ctx.agentId, childPhase.handle.agent.id, { steerType: "parent", body: msg });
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
					const ctrlState = await os.waitIfPaused(ctx.signal);
					if (ctrlState === "coalescing") {
						return { text: "Run is coalescing — wrap up and nominate best verified result." };
					}
					const requestedIds = Array.isArray(args.agent_ids)
						? args.agent_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
						: [];
					const targets = requestedIds.length
						? requestedIds
							.map((id) => os.spawnedChildren.get(id) ?? [...os.spawnedChildren.values()].find((c) => c.agentId === id))
							.filter((c): c is NonNullable<typeof c> => Boolean(c))
						: [...os.spawnedChildren.values()].filter((c) => c.parentAgentId === ctx.agentId);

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

					const outcome = await os.withParkedWait(ctx.agentId, async (): Promise<AwaitRaceResult> => {
						try {
							const childPromise: Promise<AwaitRaceResult> = (
								mode === "any"
									? Promise.race(targets.map((t) => t.promise)).then((r) => [r])
									: Promise.all(targets.map((t) => t.promise))
							).then((results) => ({ kind: "settled", results }));

							const msgPromise: Promise<AwaitRaceResult> = os.waitForIncomingMessage(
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
						for (const [k, v] of os.spawnedChildren.entries()) {
							if (v.agentId === r.agentId) os.spawnedChildren.delete(k);
						}
					}

					// Surface recent child `#team-<subtree>` channel posts so parent Planners can explicitly crosspost verified wins to `#swarm`.
					const seenChannels = new Set<string>();
					const channelDigestLines: string[] = [];
					for (const r of settled) {
						const ag = os.store.get("agents", r.agentId);
						const sub = r.subtreeId ?? ag?.subtreeId;
						if (!sub) continue;
						const chan = r.boardChannel ?? `team-${sub}`;
						if (seenChannels.has(chan)) continue;
						seenChannels.add(chan);
						const recentPosts = os.board.recentChannelPosts?.(os.runId, chan, { limit: 4 }) ?? [];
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
					const poll = os.pollControl();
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
						os.spawnedChildren.get(id) ??
						[...os.spawnedChildren.values()].find((c) => c.agentId === id || c.handle === id);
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
					const allAgents = os.store.list("agents", { runId: os.runId });
					const matchedAgent = allAgents.find((a) => a.id === id || a.handle === id);
					const active = matchedAgent ? os.activeHandles.get(matchedAgent.id) : undefined;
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
					os.deliverSteer(ctx.agentId, matchedAgent.id, { steerType: "parent", body: msg });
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

					const caller = os.store.get("agents", ctx.agentId);
					const callerSubtree = caller?.subtreeId ?? "root";
					const allAgents = os.store.list("agents", { runId: os.runId });
					const allFindings = os.store.list("findings", { runId: os.runId });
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
							const raw = os.worktrees.diffStat(ws, os.worktrees.baseSha).trim();
							if (!raw || raw === "(no changes)" || raw === "(diff unavailable)") return "(no changes)";
							const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
							return lines.at(-1) ?? lines[0] ?? "(no changes)";
						} catch {
							return "(diff unavailable)";
						}
					};

					const now = Date.now();
					const matchingSubTopos = [...os.spawnedChildren.values()].filter((c) => {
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
						const chanPosts = os.board.recentChannelPosts?.(os.runId, chan, { limit: 20 }) ?? [];
						rows.push(
							`- [sub-topology] ${sub.handle} (id=${sub.agentId}, subtree=${sub.subtreeId}, chan=#${chan} [${chanPosts.length} posts], rootAgent=${sub.rootSubAgentId ?? "spawning"})`,
						);
					}

					for (const ag of matchedAgents) {
						const active = os.activeHandles.get(ag.id);
						const status = active?.isParked ? "parked" : ag.status;
						const chan = ag.boardChannel ?? (ag.subtreeId ? `team-${ag.subtreeId}` : "swarm");
						const chanPosts = os.board.recentChannelPosts?.(os.runId, chan, { limit: 20 }) ?? [];
						const liveParkMs = active?.isParked && active.parkedSinceMs ? Math.max(0, now - active.parkedSinceMs) : 0;
						const liveTurnGrossMs = active?.activeTurnStartedAt ? Math.max(0, now - active.activeTurnStartedAt) : 0;
						const liveExecMs = Math.max(0, liveTurnGrossMs - (active?.currentTurnParkedWaitMs ?? 0) - liveParkMs);
						const execMs = (ag.spent.exec_ms ?? 0) + liveExecMs;
						const provWaitMs = ag.spent.provider_wait_ms ?? 0;
						const parkWaitMs = (ag.spent.parked_wait_ms ?? 0) + liveParkMs;
						const recentTools = (os.recentToolsByAgent.get(ag.id) ?? []).slice(-toolsLimit);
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
		const allowedTopologies = os.resolveAllowedSpawnTopologies(opts.allowedSpawnTopologies);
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
				if (os.workAbort.signal.aborted || os.isInCloseoutReserve()) {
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
				const parentRec = os.store.get("agents", ctx.agentId);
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
				const combined = AbortSignal.any([os.workAbort.signal, subAbort.signal]);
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
							os.deliverSteer(ctx.agentId, subEntry.rootSubAgentId, {
								steerType: "parent",
								body: msg,
							});
						}
					},
				};

				const promise: Promise<SpawnedChildOutcome> = (async () => {
					try {
						const out = await os.runSubTopology({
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
				os.spawnedChildren.set(subId, subEntry);

				return {
					text: `Launched sub-topology ${handle} (topology=${topologyName}, id=${subId}, depth=${parentDepth + 1}, chan=#${subBoardChannel}). Collect results via await_agents(agent_ids=["${subId}"]) or inspect live via inspect_children.`,
					data: { agentId: subId, handle, topology: topologyName, subtreeId, boardChannel: subBoardChannel, depth: parentDepth + 1 },
				};
			},
		});
	}

	if (opts.skills !== false && os.skills.renderOnDemandCatalog(role, opts.excludeSkills).length > 0) {
		tools.push(loadSkillTool(os.skills, os.bus));
	}

	if (opts.codeMode) {
		tools.push(
			createCodeModeTool({
				runId: os.runId,
				runDir: os.runDir,
				bus: os.bus,
				store: os.store,
				artifacts: os.artifacts,
				worktrees: os.worktrees,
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
				const explorer = await os.spawnWorker({
					role: "explorer",
					parentAgentId: ctx.agentId,
					workspace: ctx.workspace ?? os.worktrees.trunkPath,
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
						artifacts: os.artifacts,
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
				bus: os.bus,
				secrets: os.secrets,
				artifacts: os.artifacts,
				readOnly: opts.readOnly,
				networkOff: os.networkOffWorkers,
				allowDockerSocket: os.allowDockerSocket,
				deniedReadPaths: opts.deniedReadPaths ?? os.runDeniedReadPaths,
				editFormat: opts.editFormat,
			}),
		);
	}

	return tools.sort((a, b) => a.name.localeCompare(b.name));
}
