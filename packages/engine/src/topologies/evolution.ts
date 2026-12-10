import {
	assertNever,
	BOARD_POST_KINDS,
	type BoardPostKind,
	type EvolutionOperator,
	type ExecutionControlMode,
	type Finding,
	type IncomingAgentEnvelope,
	newId,
	type SwarmOsApi,
	type ToolDefinition,
	type TopologyOutcome,
	type TopologyPlugin,
	type WorkerHandle,
} from "@one-piece/core";
import {
	type CheckpointPolicy,
	estimateFirstPrinciplesBound,
	evaluateResearcherCheckpoint,
	type HumanCheckpointHandler,
	refineRooflineBound,
	type RooflineBound,
	type TheoreticalBound,
} from "../bounds.ts";
import { EvolutionArchiveService } from "../evolution-archive.ts";
import { buildEvolutionDirectorTools } from "./evolution-tools.ts";

export interface EvolutionTopologyOptions {
	/** Soft backward-compatible alias (async GA runs until convergence, Roofline checkpoint, coalesce, or reserve). */
	generations?: number | "unbounded";
	/** Soft backward-compatible initial-width suggestion (NEVER enforced as a hard worker cap). */
	populationPerGen?: number;
	/** Soft stagnation window before triggering checkpoint/stop in fallback mode. */
	plateauGenerations?: number;
	includeNegativeMemory?: boolean;
	/** Run serial Phase-0 2-Tier Roofline Bound Analyst BEFORE seeding families (guides opening strategy). */
	estimateBounds?: boolean;
	/** Pre-supplied Roofline bound (useful for tests or caller overrides). */
	initialBound?: TheoreticalBound;
	/** Execution control mode ("eval" vs "research"). Defaults to `os.controlMode ?? "research"`. */
	controlMode?: ExecutionControlMode;
	/** Policy when hitting a Researcher Checkpoint. */
	checkpointPolicy?: CheckpointPolicy;
	/** Optional callback when `checkpointPolicy === "interactive"`. */
	onHumanCheckpoint?: HumanCheckpointHandler;
	/** Wave-boundary Field Guide consolidation mode (default "deterministic"). */
	dreamingMode?: "deterministic" | "llm";
	/** Allow mutators to read/post on Board v3 channels (default true in Evolution v4). */
	enableBoard?: boolean;
	/** Immediately launch 1 speculative baseline worker in parallel with Director startup to eliminate cold-start delay (default true when pool capacity >= 2 and width >= 2). */
	eagerBaselineSeed?: boolean;
}

export interface ActiveEvolutionJob {
	readonly id: string;
	readonly familyId: string;
	readonly parentDirectorId: string;
	readonly handle: string;
	readonly role: "worker";
	readonly operator: EvolutionOperator;
	readonly promise: Promise<{
		readonly id: string;
		readonly familyId: string;
		readonly handle: string;
		readonly role: "worker";
		readonly operator: EvolutionOperator;
		readonly status: string;
		readonly branch?: string;
		readonly findingId?: string;
		readonly score?: number;
		readonly accepted?: boolean;
		readonly summary: string;
	}>;
	readonly cancel: () => void;
	readonly steer: (msg: string, opts?: { sourcePostId?: string; steerType?: "director" | "insight_fanout" }) => Promise<void>;
}

/**
 * Evolution v4 — Director-Led Asynchronous Recursive Genetic Algorithm:
 * - Serial Phase-0 2-Tier Roofline Bound Analyst runs BEFORE initial family seeding so physical + bottleneck
 *   ceilings guide the Root Director's opening strategy instead of blind guessing.
 * - Thin Root Evolution Director (`role: "planner"`, `canSpawn: true`) backed by pure-TypeScript
 *   `EvolutionArchiveService` drives strict GA operations via dedicated tools (`evo_launch_family`,
 *   `evo_spawn_mutation`, `evo_spawn_crossover`, `evo_stop_family`, `evo_transfer_insight`, `evo_inspect_diff`,
 *   `evo_archive_status`, `evo_await`).
 * - Zero wave barriers & zero artificial wall-clock time-slicing (`await` defaults to `mode="any"`).
 * - Real code-level crossover/merge subtrees inspect Partner B's actual `git diff` + detached read-only checkout.
 * - Unbounded optional recursion: Directors may spawn Child Family Directors (`mode="subdirector"`) OR straight
 *   leaf mutators (`role: "worker"`, compile-time `canSpawn: false`), bounded strictly by budget & PhysicsConcurrencyGovernor.
 * - Reactive Roofline empirical clamping, Paradigm-Shift Steering, and External Control-Plane (`waitIfPaused` / `pollControl`).
 */
export function evolutionTopology(opts: EvolutionTopologyOptions = {}): TopologyPlugin {
	const isUnbounded = opts.generations === "unbounded" || opts.generations === Number.POSITIVE_INFINITY;
	const softMaxFallbackWaves = isUnbounded
		? Number.POSITIVE_INFINITY
		: Math.max(1, typeof opts.generations === "number" ? opts.generations : 3);
	const softInitialWidth = Math.max(1, opts.populationPerGen ?? 4);
	const plateauLimit = Math.max(1, opts.plateauGenerations ?? (isUnbounded ? 3 : 2));
	const includeNegativeMemory = opts.includeNegativeMemory ?? true;
	const dreamingMode = opts.dreamingMode ?? "deterministic";
	const enableBoard = opts.enableBoard ?? true;

	return {
		name: "evolution",
		description:
			"Asynchronous Director-led recursive genetic algorithm over a shared verified git archive with serial Phase-0 Roofline guidance, code-level crossover, Board v3 cross-family transfer, and paradigm-shift steering.",
		async run(os: SwarmOsApi, { goal, rubric, signal, closeoutSignal }): Promise<TopologyOutcome> {
			const isRootEvolution = (os.depth ?? 0) === 0;
			const ownSubtreeId = os.subtreeId ?? "root";
			const ownDepth = os.depth ?? 0;
			const ownDefaultChannel = isRootEvolution ? "swarm" : `team-${ownSubtreeId}`;
			const controlMode: ExecutionControlMode = opts.controlMode ?? os.controlMode ?? "research";
			const checkpointPolicy: CheckpointPolicy | undefined = opts.checkpointPolicy;
			const activeJobs = new Map<string, ActiveEvolutionJob>();
			const directorHandles = new Map<string, WorkerHandle>();
			let activeSteeringNotes: string[] = [...(os.activeSteeringNotes?.() ?? [])];
			let stopRequestedByCheckpoint = false;
			let checkpointStopReason = "";
			let lastCheckpointTick = 0;

			// Pause gate before Phase-0
			const initCtrl = await os.waitIfPaused?.(signal);
			if (initCtrl === "coalescing" || signal.aborted) {
				return { status: "stopped", summary: "Evolution stopped before Phase-0." };
			}

			// 1. Optional Phase-0 2-Tier Roofline Bound Discovery (only when explicitly requested at root)
			let currentBound: RooflineBound | undefined = opts.initialBound;
			if (!currentBound && opts.estimateBounds && isRootEvolution && !signal.aborted && !os.isInCloseoutReserve()) {
				os.bus.emit(os.runId, "phase.changed", {
					to: "evolution-roofline-phase0",
					reason: "Deriving Phase-0 2-Tier Roofline Limit Ladder before family seeding",
				});
				currentBound = await estimateFirstPrinciplesBound(os, { goal, rubric, signal });
			}

			const archive = new EvolutionArchiveService({
				initialBound: currentBound,
				higherIsBetter: currentBound?.higherIsBetter ?? true,
			});

			const familyDisplayName = (familyId: string): string => {
				if (familyId === "all") return "all families";
				return archive.getFamily(familyId)?.name ?? familyId;
			};

			const unregisterFamilyResolver = os.registerFamilyResolver?.({
				resolveFamilyMeta: (subtreeId) => {
					const rawId = subtreeId.includes("/") ? subtreeId.split("/").at(-1)! : subtreeId;
					const fam = archive.getFamily(subtreeId) ?? archive.getFamily(rawId);
					if (!fam) return undefined;
					const best = archive.bestElite(fam.id);
					return {
						name: fam.name,
						channel: fam.channel,
						hypothesis: fam.hypothesis,
						nicheTag: fam.nicheTag,
						bestScore: best?.score,
					};
				},
				resolveSubtreeByChannel: (channel) => {
					const fam = archive.getFamilyByChannel(channel);
					if (!fam) return undefined;
					return ownSubtreeId === "root" ? fam.id : `${ownSubtreeId}/${fam.id}`;
				},
			});

			// Live agent -> family/operator registry so ANY verified finding (from leaf workers,
			// recursive `spawn_topology` descendants, OR direct Director synthesis) streams into
			// `EvolutionArchiveService` immediately!
			const agentMeta = new Map<
				string,
				{ readonly familyId: string; readonly operator: EvolutionOperator; readonly parentFindingIds?: readonly string[] }
			>();
			let directorLaunchedAnyFamily = false;
			let directorUsedEvoTools = false;
			const passiveFallbackAuthors = new Set<string>();
			let directorDirectFamilyId: string | undefined;
			const subTopologyFamilyByPrefix = new Map<string, string>();
			const candidateCheckouts = new Map<string, string>();
			const ensureCandidateCheckout = (branch: string, labelHint?: string): string | undefined => {
				const existing = candidateCheckouts.get(branch);
				if (existing) return existing;
				if (!os.worktrees.createReadOnlyReference) return undefined;
				try {
					const slug = (labelHint ?? branch).replace(/[^a-zA-Z0-9._-]/g, "-").slice(-36);
					const refPath = os.worktrees.createReadOnlyReference(branch, `evo-${slug}-${candidateCheckouts.size + 1}`);
					candidateCheckouts.set(branch, refPath);
					return refPath;
				} catch {
					return undefined;
				}
			};
			const familyWorktrees = new Map<
				string,
				{
					readonly agentId: string;
					readonly handle: string;
					readonly familyId: string;
					readonly operator: EvolutionOperator;
					readonly workspace: string;
					readonly branch?: string;
					status: "running" | "done" | "interrupted" | "failed";
				}
			>();
			const oneLineDiffStat = (workspace: string): string => {
				try {
					const raw = os.worktrees.diffStat(workspace, os.worktrees.baseSha).trim();
					if (!raw || raw === "(no changes)" || raw === "(diff unavailable)") return "(no changes)";
					const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
					return lines.at(-1) ?? lines[0] ?? "(no changes)";
				} catch {
					return "(diff unavailable)";
				}
			};
			const ensureDirectorDirectFamily = (directorAgentId: string): string => {
				if (directorDirectFamilyId && archive.getFamily(directorDirectFamilyId)) return directorDirectFamilyId;
				const fam = archive.launchFamily({
					directorAgentId,
					name: "director-direct",
					hypothesis: "Direct verified synthesis authored by Evolution Director",
					nicheTag: "director-direct",
					depth: ownDepth,
				});
				directorDirectFamilyId = fam.id;
				return fam.id;
			};
			const ensureSubTopologyFamily = (subtreeKey: string, directorAgentId: string): string => {
				const existingId = subTopologyFamilyByPrefix.get(subtreeKey);
				if (existingId && archive.getFamily(existingId)) return existingId;
				const shortName = subtreeKey.split("/").at(-1) ?? subtreeKey;
				const fam = archive.launchFamily({
					directorAgentId,
					name: `sub:${shortName}`,
					hypothesis: `Recursive sub-topology (${subtreeKey})`,
					nicheTag: shortName.slice(0, 40) || "subtopology",
					depth: ownDepth + 1,
				});
				subTopologyFamilyByPrefix.set(subtreeKey, fam.id);
				return fam.id;
			};

			let primaryDirectorAgentId = "";
			const unsubLiveArchive = os.bus.on((ev) => {
				if (ev.runId !== os.runId || ev.type !== "finding.verdict") return;
				const findingId = typeof ev.data.findingId === "string" ? ev.data.findingId : undefined;
				if (!findingId) return;
				const finding = os.store.get("findings", findingId);
				if (!finding) return;
				const author = os.store.get("agents", finding.authorAgentId);
				if (!author?.branch) return;

				const isOwnDirector = directorHandles.has(author.id);
				const isInOwnSubtree =
					isRootEvolution ||
					isOwnDirector ||
					author.subtreeId === ownSubtreeId ||
					Boolean(author.subtreeId?.startsWith(`${ownSubtreeId}/`));
				if (!isInOwnSubtree) return;

				const meta = agentMeta.get(author.id);
				let familyId: string | undefined = meta?.familyId;
				let operator: EvolutionOperator = meta?.operator ?? "mutate";
				if (!familyId && author.subtreeId && archive.getFamily(author.subtreeId)) {
					familyId = author.subtreeId;
				}
				if (!familyId && isOwnDirector) {
					familyId = ensureDirectorDirectFamily(author.id);
					operator = "crossover";
				}
				if (!familyId) {
					// Descendant finding from a recursive `spawn_topology` sub-run: stream it live into this parent's archive!
					const subPrefix = `${ownSubtreeId}/`;
					const rawSub = author.subtreeId ?? author.handle ?? author.id;
					const childSegment = rawSub.startsWith(subPrefix)
						? `${ownSubtreeId}/${rawSub.slice(subPrefix.length).split("/")[0]}`
						: rawSub.split("/")[0] || rawSub;
					familyId = ensureSubTopologyFamily(childSegment, primaryDirectorAgentId || author.id);
					operator = "subtopology";
				}
				if (!familyId) return;
				// Commit any dirty WIP on the author's branch so evo_inspect_diff / evo_spawn_crossover immediately see the verified code!
				if (author.workspace) {
					try {
						os.worktrees.commitWip(author.workspace, `evo-verified(${finding.id})`);
					} catch {
						// Best-effort commit; worktree may already be clean or closed.
					}
					if (!familyWorktrees.has(author.id)) {
						familyWorktrees.set(author.id, {
							agentId: author.id,
							handle: author.handle,
							familyId,
							operator,
							workspace: author.workspace,
							branch: author.branch,
							status: author.status === "running" || author.status === "parked" ? "running" : "done",
						});
					}
				}
				const headSha = author.workspace ? os.worktrees.headSha(author.workspace) ?? os.worktrees.baseSha : os.worktrees.baseSha;
				const sub = finding.submissions.at(-1);
				const treeSha =
					sub?.treeSha ??
					sub?.artifactSha256 ??
					(author.workspace ? os.worktrees.treeSha?.(author.workspace) ?? os.worktrees.diffSha(author.workspace) : headSha);
				const diffStat = author.workspace ? os.worktrees.diffStat(author.workspace, os.worktrees.baseSha) : "";
				archive.recordCandidate({
					finding,
					familyId,
					branch: author.branch,
					commitSha: headSha,
					treeSha,
					operator,
					parentFindingIds: meta?.parentFindingIds ?? finding.buildsOn,
					diffStat,
					summary: finding.summary || finding.claim,
					explicitlyReported: !passiveFallbackAuthors.has(author.id),
				});
			});

			const syncControlPlane = async (): Promise<"running" | "coalescing" | "aborted"> => {
				const gate = (await os.waitIfPaused?.(signal)) ?? (signal.aborted ? "aborted" : "running");
				const polled = os.pollControl?.();
				if (polled?.newSteeringNotes.length) {
					activeSteeringNotes = [...activeSteeringNotes, ...polled.newSteeringNotes];
				}
				if (polled?.boundOverride && archive.roofline) {
					archive.applyBoundOverride(polled.boundOverride);
				}
				return gate;
			};

			const runReactiveRooflineAndCheckpoint = async (recentEvidence?: string): Promise<string> => {
				const best = archive.bestElite();
				if (!best) return "";
				const notes: string[] = [];

				if (archive.roofline) {
					const refined = await refineRooflineBound(os, {
						bound: archive.roofline,
						bestScore: best.score,
						goal,
						recentEvidence,
						allowLlmRefinement: false,
						signal,
					});
					archive.setRoofline(refined.bound);
					if (refined.paradigmBroken) {
						notes.push(
							`ROOFLINE BREAKTHROUGH: Verified score ${best.score.toFixed(4)} broke the prior Tier-2 paradigm ceiling!`,
						);
					}
				}

				if (archive.evaluations > lastCheckpointTick && (archive.roofline || isUnbounded)) {
					lastCheckpointTick = archive.evaluations;
					const ckpt = await evaluateResearcherCheckpoint(os, {
						goal,
						generation: archive.evaluations,
						bestScore: best.score,
						bound: archive.roofline,
						scoreHistory: archive.getScoreHistory(),
						distinctBasins: archive.distinctNicheCount(),
						controlMode,
						checkpointPolicy,
						onHumanCheckpoint: opts.onHumanCheckpoint,
						negativeMemory: archive.getNegativeMemory().map((n) => `[${n.familyId}] ${n.hypothesis} -> ${n.failureReason}`),
						signal,
					});
					switch (ckpt.action) {
						case "paradigm_shift": {
							archive.setParadigmShift({
								targetAssumption: ckpt.targetAssumption,
								directive: ckpt.directive,
								triggeredAtBestScore: best.score,
								triggeredAt: Date.now(),
							});
							try {
								os.board.publish({
									runId: os.runId,
									authorAgentId: "evolution-os",
									authorHandle: "roofline-governor",
									channel: "swarm",
									topic: "paradigm-shift",
									kind: "hypothesis",
									summary: `PARADIGM SHIFT [${ckpt.targetAssumption.id}]: ${ckpt.targetAssumption.assumption}`,
									body: ckpt.directive,
									isOsActor: true,
								});
							} catch {
								// Non-fatal board post.
							}
							notes.push(`*** PARADIGM-SHIFT DIRECTIVE [${ckpt.targetAssumption.id}] *** ${ckpt.directive}`);
							break;
						}
						case "interrupt_researcher": {
							notes.push(`Researcher Checkpoint Lab Brief written: ${ckpt.briefPath} (${ckpt.reason})`);
							if (ckpt.pauseRun && controlMode === "research") {
								os.store.put("control_commands", {
									id: newId("ctl"),
									runId: os.runId,
									issuedBy: "os",
									createdAt: Date.now(),
									payload: { type: "pause", reason: `Researcher checkpoint: ${ckpt.reason}` },
								});
								const gate = await syncControlPlane();
								if (gate === "coalescing") {
									stopRequestedByCheckpoint = true;
									checkpointStopReason = "Human chose to coalesce during Researcher Checkpoint pause";
								}
							}
							break;
						}
						case "coalesce": {
							stopRequestedByCheckpoint = true;
							checkpointStopReason = ckpt.reason;
							os.bus.emit(os.runId, "phase.changed", {
								to: "researcher-coalesce",
								reason: ckpt.reason,
							});
							notes.push(`CHECKPOINT COALESCE: ${ckpt.reason}. Wrap up immediately so the best verified elite is nominated.`);
							break;
						}
						case "continue": {
							if (ckpt.steeringNote) activeSteeringNotes.push(ckpt.steeringNote);
							if (ckpt.updatedBound) archive.applyBoundOverride(ckpt.updatedBound);
							if (ckpt.advisoryBriefPath) {
								notes.push(`Eval-mode advisory checkpoint logged (${ckpt.advisoryBriefPath}); continuing search.`);
							}
							break;
						}
					}
				}
				return notes.join("\n");
			};

			const spawnLeafWorkerJob = (params: {
				directorAgentId: string;
				familyId: string;
				operator: EvolutionOperator;
				handle: string;
				baseRef: string;
				prompt: string;
				parentFindingIds?: readonly string[];
				avoidDrivers?: readonly string[];
				crossoverMeta?: { crossoverId: string; parentA: string; parentB: string; branchA: string; branchB: string; parentMaxScore: number; refPath?: string };
			}): ActiveEvolutionJob => {
				const jobId = newId("evo");
				const family = archive.getFamily(params.familyId);
				const workerSubtreeId = ownSubtreeId === "root" ? params.familyId : `${ownSubtreeId}/${params.familyId}`;
				const channel = family?.channel ?? `team-${workerSubtreeId}`;
				const jobAbort = new AbortController();
				let runningHandle: WorkerHandle | undefined;
				let cancelled = false;

				const promise = (async () => {
					let worker: WorkerHandle | undefined;
					try {
						const combined = AbortSignal.any([signal, jobAbort.signal]);
						worker = await os.spawnWorker({
							role: "worker",
							handle: params.handle,
							parentAgentId: params.directorAgentId,
							subtreeId: workerSubtreeId,
							depth: ownDepth + 1,
							baseRef: params.baseRef,
							avoidDrivers: params.avoidDrivers,
							canSpawn: false,
							passiveSnapshotOnExit: false,
							cacheKeyPrefix: `${os.runId}:evolution-mutator`,
							skills: ["evolution-hygiene"],
							toolScope: {
								board: enableBoard ? "read-write" : "none",
								defaultChannel: channel,
								defaultPostVisibility: "subtree",
								artifacts: true,
								findings: true,
								tasks: false,
								nominate: false,
								scheduler: "auto",
								canSpawn: false,
								spawnAgents: false,
								spawnTopology: false,
								evolutionDirector: false,
							},
							systemPrompt: [
								"You are an asynchronous evolutionary mutator in an isolated git worktree (cannot spawn sub-agents).",
								"Build a COMPLETE, self-contained, end-to-end verifiable candidate (or code-level crossover merge), test it rigorously, and call `report_finding` with a numeric `score` when measurable (pass `credited_post_ids` if peer posts helped).",
								"Use Swarm Reddit to collaborate: post concise insights/blockers/dead-ends via `board_post` with flair `kind`, endorse helpful peer posts via `board_react`, browse teammates via `swarm_users`, and ask private 1:1 questions away from the board via `dm_send`/`dm_inbox`.",
							].join("\n"),
						});
						runningHandle = worker;
						agentMeta.set(worker.agent.id, {
							familyId: params.familyId,
							operator: params.operator,
							parentFindingIds: params.parentFindingIds,
						});
						familyWorktrees.set(worker.agent.id, {
							agentId: worker.agent.id,
							handle: worker.agent.handle,
							familyId: params.familyId,
							operator: params.operator,
							workspace: worker.workspace,
							branch: worker.branch,
							status: "running",
						});
						archive.attachAgent(params.familyId, worker.agent.id);
						if (cancelled || jobAbort.signal.aborted) {
							return {
								id: jobId,
								familyId: params.familyId,
								handle: worker.agent.handle,
								role: "worker" as const,
								operator: params.operator,
								status: "interrupted",
								branch: worker.branch,
								summary: "Cancelled before turn start.",
							};
						}

						const baseHeadSha = os.worktrees.headSha(worker.workspace) ?? params.baseRef;
						const res = await worker.runTurn(params.prompt, { signal: combined });
						const wtEntry = familyWorktrees.get(worker.agent.id);
						if (wtEntry) {
							wtEntry.status = res.status === "completed" ? "done" : res.status === "interrupted" ? "interrupted" : "failed";
						}

						const wipSha = res.workspaceSnapshot?.wipSha ?? os.worktrees.commitWip(worker.workspace, `evo(${params.familyId}:${params.operator})`);
						const headAfter = res.workspaceSnapshot?.headSha ?? os.worktrees.headSha(worker.workspace) ?? baseHeadSha;
						// Compare strictly against this worker's own parent branch head (`baseHeadSha`), NOT global repo baseSha!
						const hasEdits = Boolean(wipSha) || (Boolean(headAfter) && headAfter !== baseHeadSha);

						const treeSha = res.workspaceSnapshot?.treeSha ?? os.worktrees.treeSha?.(worker.workspace) ?? os.worktrees.diffSha(worker.workspace);
						const diffStat = os.worktrees.diffStat(worker.workspace, baseHeadSha);

						let finding: Finding | undefined = os.store
							.list("findings", { runId: os.runId })
							.filter((f) => f.authorAgentId === worker!.agent.id)
							.at(-1);

						let explicitlyReported = Boolean(finding);
						if (!finding && (res.status === "completed" || (res.status === "interrupted" && hasEdits))) {
							explicitlyReported = false;
							passiveFallbackAuthors.add(worker.agent.id);
							const verifySig = closeoutSignal ?? os.closeoutSignal ?? new AbortController().signal;
							finding = await os.trust.submitFinding(
								{
									agentId: worker.agent.id,
									driverId: worker.agent.driverId,
									workspace: worker.workspace,
									claim: `${params.handle} (${params.operator})`,
									summary: res.finalText.slice(0, 1200) || `Evolution ${params.operator} candidate`,
									level: "empirical",
									buildsOn: params.parentFindingIds?.length ? [...params.parentFindingIds] : undefined,
								},
								verifySig,
							);
						}

						let score: number | undefined;
						let accepted = false;
						const alreadyPostedForFinding = (findingId: string): boolean =>
							os.store
								.list("posts", { runId: os.runId })
								.some((p) => p.labels?.["os:finding"] === findingId);

						if (finding && worker.branch) {
							const rec = archive.recordCandidate({
								finding,
								familyId: params.familyId,
								branch: worker.branch,
								commitSha: headAfter,
								treeSha,
								operator: params.operator,
								parentFindingIds: params.parentFindingIds,
								diffStat,
								summary: finding.summary || res.finalText.slice(0, 320),
								explicitlyReported,
							});
							score = rec.elite?.score ?? finding.score;
							accepted = finding.status === "accepted";

							// Auto-project high-signal candidate milestones into `#team-<family-slug>` so subtrees stay populated & searchable
							if (enableBoard && !alreadyPostedForFinding(finding.id)) {
								const famLabel = familyDisplayName(params.familyId);
								const scoreStr = score !== undefined && Number.isFinite(score) ? score.toFixed(4) : "n/a";
								const shouldPostWin = accepted && (explicitlyReported || rec.improvedFamily || rec.improvedGlobal);
								const shouldPostFailure = !accepted;
								if (shouldPostWin) {
									const bestTag = rec.improvedGlobal
										? " [NEW GLOBAL BEST]"
										: rec.improvedFamily
											? " [NEW FAMILY BEST]"
											: "";
									try {
										os.board.publish({
											runId: os.runId,
											authorAgentId: worker.agent.id,
											authorHandle: worker.agent.handle,
											channel,
											subtreeId: workerSubtreeId,
											topic: params.operator === "crossover" ? "crossover-win" : "candidate-win",
											kind: "discovery",
											summary: `${params.operator} in ${famLabel}: score=${scoreStr}${bestTag}`,
											body: [
												finding.claim ? `Claim: ${finding.claim}` : "",
												finding.summary || res.finalText.slice(0, 400),
												diffStat ? `Diff stat:\n${diffStat.slice(0, 320)}` : "",
											].filter(Boolean).join("\n\n"),
											labels: {
												"os:auto": "true",
												"os:verified": "true",
												"os:finding": finding.id,
												"os:family": params.familyId,
												"os:operator": params.operator,
												...(score !== undefined && Number.isFinite(score) ? { "os:score": String(score) } : {}),
											},
											isOsActor: true,
										});
									} catch {
										// Non-fatal board projection.
									}
								} else if (shouldPostFailure) {
									const reasonMsg = finding.rounds.at(-1)?.message ?? `Finding ${finding.id} status=${finding.status}`;
									try {
										os.board.publish({
											runId: os.runId,
											authorAgentId: worker.agent.id,
											authorHandle: worker.agent.handle,
											channel,
											subtreeId: workerSubtreeId,
											topic: "dead-end",
											kind: "dead_end",
											summary: `Rejected ${params.operator} in ${famLabel} (status=${finding.status}, score=${scoreStr})`,
											body: [
												finding.claim ? `Attempted: ${finding.claim}` : "",
												`Outcome: ${reasonMsg}`,
												finding.summary ? `Notes: ${finding.summary.slice(0, 320)}` : "",
											].filter(Boolean).join("\n\n"),
											labels: {
												"os:auto": "true",
												"os:finding": finding.id,
												"os:family": params.familyId,
												"os:operator": params.operator,
											},
											isOsActor: true,
										});
									} catch {
										// Non-fatal board projection.
									}
								}
							}
						} else {
							const failReason = res.error ?? "Worker exited without verifiable edits";
							archive.recordNegativeMemory(
								params.familyId,
								params.prompt.slice(0, 140),
								failReason,
							);
							if (enableBoard && worker) {
								const famLabel = familyDisplayName(params.familyId);
								try {
									os.board.publish({
										runId: os.runId,
										authorAgentId: worker.agent.id,
										authorHandle: worker.agent.handle,
										channel,
										subtreeId: workerSubtreeId,
										topic: "dead-end",
										kind: "dead_end",
										summary: `Dead-end ${params.operator} in ${famLabel}: ${failReason.slice(0, 110)}`,
										body: `Worker @${worker.agent.handle} (${params.operator}) exited without verifiable edits.\nReason: ${failReason}`,
										labels: {
											"os:auto": "true",
											"os:family": params.familyId,
											"os:operator": params.operator,
										},
										isOsActor: true,
									});
								} catch {
									// Non-fatal board projection.
								}
							}
						}

						if (params.crossoverMeta) {
							const beatBothParents =
								Boolean(accepted) &&
								score !== undefined &&
								(archive.roofline?.higherIsBetter === false
									? score < params.crossoverMeta.parentMaxScore - 1e-9
									: score > params.crossoverMeta.parentMaxScore + 1e-9);
							os.bus.emit(os.runId, "evolution.crossover_completed", {
								crossoverId: params.crossoverMeta.crossoverId,
								parentA: params.crossoverMeta.parentA,
								parentB: params.crossoverMeta.parentB,
								beatBothParents,
								childScore: score,
								parentMaxScore: params.crossoverMeta.parentMaxScore,
								findingId: finding?.id,
							});
						}

						return {
							id: jobId,
							familyId: params.familyId,
							handle: worker.agent.handle,
							role: "worker" as const,
							operator: params.operator,
							status: res.status,
							branch: worker.branch,
							findingId: finding?.id,
							score,
							accepted,
							summary: (finding?.summary || res.finalText || "Worker finished.").slice(0, 360),
						};
					} catch (err) {
						return {
							id: jobId,
							familyId: params.familyId,
							handle: params.handle,
							role: "worker" as const,
							operator: params.operator,
							status: "failed",
							summary: err instanceof Error ? err.message : String(err),
						};
					} finally {
						if (worker) {
							archive.detachAgent(params.familyId, worker.agent.id);
							await worker.close().catch(() => {});
						}
						if (params.crossoverMeta?.refPath) {
							os.worktrees.remove(params.crossoverMeta.refPath);
						}
					}
				})();

				const job: ActiveEvolutionJob = {
					id: jobId,
					familyId: params.familyId,
					parentDirectorId: params.directorAgentId,
					handle: params.handle,
					role: "worker",
					operator: params.operator,
					promise,
					cancel: () => {
						cancelled = true;
						jobAbort.abort(new Error(`Cancelled ${params.handle}`));
						void runningHandle?.interrupt?.().catch(() => {});
					},
					steer: async (msg: string, steerOpts?: { sourcePostId?: string; steerType?: "director" | "insight_fanout" }) => {
						if (runningHandle) {
							if (os.deliverSteer) {
								os.deliverSteer(params.directorAgentId, runningHandle.agent.id, {
									steerType: steerOpts?.steerType ?? "director",
									body: msg,
									sourcePostId: steerOpts?.sourcePostId,
								});
							} else {
								await runningHandle.steer?.(msg).catch(() => {});
							}
						}
					},
				};
				activeJobs.set(jobId, job);
				return job;
			};

			const buildDirectorTools = (directorAgentId: string): ToolDefinition[] =>
				buildEvolutionDirectorTools(
					{
						os,
						signal,
						goal,
						rubric,
						archive,
						activeJobs,
						directorHandles,
						familyWorktrees,
						activeSteeringNotes,
						isRootEvolution,
						ownSubtreeId,
						ownDepth,
						ownDefaultChannel,
						enableBoard,
						includeNegativeMemory,
						getStopRequestedByCheckpoint: () => stopRequestedByCheckpoint,
						markDirectorUsedEvoTools: () => { directorUsedEvoTools = true; },
						markDirectorLaunchedAnyFamily: () => { directorLaunchedAnyFamily = true; },
						ensureCandidateCheckout,
						oneLineDiffStat,
						familyDisplayName,
						syncControlPlane,
						runReactiveRooflineAndCheckpoint,
						spawnLeafWorkerJob,
					},
					directorAgentId,
				);

			// 2. Launch Unified Evolution Director (`role: "planner"`, `canSpawn: true`, `passiveSnapshotOnExit: false`)
			os.bus.emit(os.runId, "phase.changed", {
				to: "evolution-director",
				reason: `Launching Evolution Director (depth=${ownDepth}, subtree=${ownSubtreeId}, zero wave barriers, code-level crossover)`,
			});

			const rootKey = newId("rootdir");
			const rootTools = buildDirectorTools(rootKey);
			const rootDirector = await os.spawnWorker({
				role: "planner",
				handle: isRootEvolution ? "evolution-director" : `evo-director-d${ownDepth}`,
				subtreeId: ownSubtreeId,
				depth: ownDepth,
				canSpawn: true,
				allowDuringCloseout: isRootEvolution,
				passiveSnapshotOnExit: false,
				cacheKeyPrefix: `${os.runId}:evolution-director`,
				tools: rootTools,
				toolScope: {
					board: "read-write",
					defaultChannel: ownDefaultChannel,
					defaultPostVisibility: isRootEvolution ? "global" : "subtree",
					subtreeId: ownSubtreeId,
					artifacts: true,
					findings: true,
					tasks: false,
					nominate: false,
					canSpawn: true,
					spawnTopology: true,
					evolutionDirector: true,
					sidekick: true,
				},
				systemPrompt: [
					isRootEvolution
						? "You are the Root Evolution Director running an Asynchronous, Recursive Genetic Algorithm over a shared verified git archive."
						: `You are a Recursive Evolution Director (depth=${ownDepth}, subtree=${ownSubtreeId}, channel=#${ownDefaultChannel}) running a scoped Asynchronous Genetic Algorithm. Your winning candidate will be returned to your parent Director.`,
					"You have dedicated GA tools (`evo_launch_family`, `evo_spawn_mutation`, `evo_spawn_crossover`, `evo_inspect_diff`, `evo_checkout_candidate`, `evo_stop_family`, `evo_transfer_insight`, `evo_archive_status`, `evo_await`, `evo_nominate`), recursive composition + observability (`spawn_topology`, `await_agents`, `steer_or_cancel_agent`, `inspect_children`), and Swarm Reddit: Message Board (`board_post` with flair `kind`, `board_react`, `board_edit`, `board_search`, `board_visit`, `board_wait`), Users directory (`swarm_users`), and Private DMs (`dm_send`, `dm_inbox`).",
					"Protocol:",
					"1. Launch distinct orthogonal genetic families promptly via `evo_launch_family` (for straight leaf workers) or `spawn_topology` (for deeper recursive sub-directors or nested topologies). CRITICAL: Every genetic family must target a COMPLETE, SELF-CONTAINED, END-TO-END verifiable solution exploring a distinct algorithmic/architectural strategy — NEVER split a coupled codebase into partial submodule stubs that fail full verification on their own!",
					"2. Schedule asynchronously with `evo_await(mode='any')` (or `await_agents(mode='any')` for sub-topologies) so you react immediately when ANY child finishes, fails, or DMs/`@mentions` you with a question. Do NOT micromanage workers mid-flight — use lazy `inspect_children` or `board_search(channel='team-...')` on demand when candidates finish, tie, or stall.",
					"3. When candidates finish or tie on a coarse/non-discriminating online check (e.g. file-change-only check or equal low score), NEVER trust worker self-claims of 'all requirements pass' at face value: pull compact pairwise diffs via `evo_inspect_diff(a, compare_to_ref=b)`, mount executable checkouts via `evo_checkout_candidate(id)`, and run an independent adversarial spec-compliance suite (boundary cases, error/crash paths, concurrency/ordering invariants, contract edge cases) against the top candidates. If any spec subtlety, untested edge case, or candidate divergence appears, spawn a targeted hardening mutation or crossover before nominating.",
					"4. Whenever two families (including recursive sub-topologies) achieve complementary gains, combine them via `evo_spawn_crossover(parent_a, parent_b, synthesis_hypothesis)` (or directly in your worktree + `report_finding`). Prune stagnating families with `evo_stop_family` and transfer lessons via `evo_transfer_insight` or `steer_or_cancel_agent`.",
					"5. If a `[PARADIGM-SHIFT DIRECTIVE]` arrives, stop micro-tuning the saturated Tier-2 paradigm and launch a family explicitly breaking the named assumption.",
					"6. Before concluding, verify you have independently stress-tested the leading candidate against every clause of the spec, call `evo_nominate(finding_id, rationale)` to crown it, and stop cleanly.",
				].join("\n"),
			});
			primaryDirectorAgentId = rootDirector.agent.id;
			directorHandles.set(rootKey, rootDirector);
			directorHandles.set(rootDirector.agent.id, rootDirector);

			let directorSummary = "";
			let directorExitedCleanly = false;
			let rootDirectorClosed = false;
			const closeRootDirectorOnce = async (): Promise<void> => {
				if (rootDirectorClosed) return;
				rootDirectorClosed = true;
				directorHandles.delete(rootKey);
				directorHandles.delete(rootDirector.agent.id);
				await rootDirector.close().catch(() => {});
			};

			// Eager Baseline Seed: eliminate the root Director cold-start tax by immediately launching 1 complete
			// baseline worker in parallel with Director startup whenever pool capacity & width allow >= 2 slots.
			const totalDriverCapacity = os.router
				.drivers()
				.reduce((sum, d) => sum + Math.max(1, os.router.getDriverConfig?.(d.id)?.maxConcurrent ?? 2), 0);
			const shouldEagerSeed =
				(opts.eagerBaselineSeed ?? (isRootEvolution && softInitialWidth >= 2 && totalDriverCapacity >= 2)) &&
				!signal.aborted &&
				!os.isInCloseoutReserve();

			try {
				try {
					const rooflineBrief = archive.roofline
						? [
							"## Phase-0 Research Orientation & Roofline Brief (use this to guide initial family hypotheses!)",
							`- Metric / Objective: ${archive.roofline.metricName} (${archive.roofline.higherIsBetter ? "higher is better" : "lower is better"})`,
							`- Tier-1 Hard Ceiling: ${archive.roofline.hardCeiling ?? "open / qualitative"}${archive.roofline.isProvenHard ? " [PROVEN]" : ""}`,
							`- Tier-2 Current-Paradigm Ceiling: ${archive.roofline.paradigmCeiling ?? "open / qualitative"}`,
							`- Active Bottleneck: ${archive.roofline.activeBottleneck}`,
							`- Orientation: ${archive.roofline.derivationSummary}`,
							...(archive.roofline.breakableAssumptions.length
								? [
									"- Breakable Assumptions / Levers:",
									...archive.roofline.breakableAssumptions.map((a) => `  * [${a.id} · ${a.tier}] ${a.assumption} -> Unlock: ${a.unlockHint}`),
								]
								: []),
						].join("\n")
						: "";

					const eagerSeedNotice = shouldEagerSeed
						? "An eager baseline worker (`seed-baseline-0`, family `baseline-seed`) is ALREADY launching in parallel with you to guarantee an early verified incumbent. Launch 2-3 structurally orthogonal alternative families promptly (avoiding duplicate generic approaches), then collect results with `evo_await(mode='any')`, inspect/test diverging candidates when they finish or tie, synthesize complementary fixes via `evo_spawn_crossover`, and crown the strongest via `evo_nominate`."
						: "Inspect the problem briefly if needed, then launch 3-4 structurally orthogonal complete-solution genetic families via `evo_launch_family`, await completions reactively with `evo_await(mode='any')`, inspect/test diverging candidates when they finish or tie, run code-level crossovers, and call `evo_nominate` before concluding.";

					const rootPrompt = [
						`Goal: ${goal}`,
						rubric ? `Rubric: ${rubric}` : "",
						rooflineBrief,
						activeSteeringNotes.length ? `Human Steering Notes:\n${activeSteeringNotes.map((s) => `- ${s}`).join("\n")}` : "",
						eagerSeedNotice,
					].filter(Boolean).join("\n\n");

					const dirTurnPromise = rootDirector.runTurn(rootPrompt, { signal });

					if (shouldEagerSeed) {
						const baselineFam = archive.launchFamily({
							directorAgentId: rootDirector.agent.id,
							name: "baseline-seed",
							hypothesis: "Immediate complete baseline implementation running in parallel with Director startup",
							nicheTag: "baseline",
							depth: 1,
						});
						os.bus.emit(
							os.runId,
							"evolution.family_launched",
							{
								familyId: baselineFam.id,
								directorAgentId: rootDirector.agent.id,
								name: baselineFam.name,
								hypothesis: baselineFam.hypothesis,
								nicheTag: baselineFam.nicheTag,
								depth: baselineFam.depth,
							},
							rootDirector.agent.id,
						);
						spawnLeafWorkerJob({
							directorAgentId: rootDirector.agent.id,
							familyId: baselineFam.id,
							operator: "seed",
							handle: "seed-baseline-0",
							baseRef: os.worktrees.baseSha,
							prompt: [
								`Family ${baselineFam.id} ("${baselineFam.name}", niche=${baselineFam.nicheTag}, channel=#${baselineFam.channel}) [EAGER BASELINE SEED]`,
								`Goal: ${goal}`,
								rubric ? `Rubric: ${rubric}` : "",
								rooflineBrief,
								"Build a COMPLETE, clean, end-to-end verified working baseline solution, test it thoroughly against all requirements and edge cases, and call `report_finding`.",
							].filter(Boolean).join("\n\n"),
						});
					}

					const res = await dirTurnPromise;
					directorExitedCleanly = res.status === "completed";
					directorSummary = res.finalText.slice(0, 800);
				} finally {
					// Cancel post-optimum lingering background workers ONLY when the Director exited cleanly with
					// an accepted elite. If the Director was interrupted while macro exploration budget still remains,
					// let active workers finish cleanly instead of aborting them prematurely!
					const lingering = [...activeJobs.values()];
					const hasAcceptedElite = Boolean(archive.bestElite()?.accepted || os.trust.bestVerifiedFinding(os.runId));
					if (lingering.length && !signal.aborted && !stopRequestedByCheckpoint && (!hasAcceptedElite || !directorExitedCleanly)) {
						await Promise.allSettled(lingering.map((j) => j.promise));
					} else if (lingering.length) {
						if (directorExitedCleanly && hasAcceptedElite && !signal.aborted && !stopRequestedByCheckpoint) {
							os.bus.emit(os.runId, "phase.changed", {
								to: "evolution-straggler-cancel",
								reason: `Cancelled ${lingering.length} lingering background worker(s) after Director concluded with an accepted elite`,
							});
						}
						for (const j of lingering) j.cancel();
						await Promise.allSettled(lingering.map((j) => j.promise));
					}
					activeJobs.clear();
				}

				// 3. Resilience Fallback: if the Director returned without calling any family/await GA tools
				// (e.g., scripted test driver without MCP tool calling), execute an async OS-driven evolutionary loop
				// with zero artificial time-slicing, full Roofline clamping, Paradigm-Shift steering, and waitIfPaused!
				if (!directorLaunchedAnyFamily && !directorUsedEvoTools && !signal.aborted && !os.isInCloseoutReserve()) {
					await closeRootDirectorOnce();
					const fallbackFam = archive.launchFamily({
						directorAgentId: rootDirector.agent.id,
						name: "autonomous-fallback",
						hypothesis: "Direct archive-guided evolutionary refinement",
						nicheTag: "fallback",
						depth: 1,
					});
					let staleWaves = 0;
					const genDenom = Number.isFinite(softMaxFallbackWaves) ? `/${softMaxFallbackWaves}` : "";
					for (let gen = 1; gen <= softMaxFallbackWaves; gen++) {
						const gate = await syncControlPlane();
						if (gate !== "running" || signal.aborted || os.isInCloseoutReserve() || stopRequestedByCheckpoint) break;
						os.bus.emit(os.runId, "phase.changed", { to: `evolution-gen-${gen}`, reason: `Async fallback wave ${gen}, archive=${archive.listElites().length}` });
						const elites = archive.listElites();
						const prevBest = archive.bestElite()?.score ?? Number.NEGATIVE_INFINITY;
						const jobs = Array.from({ length: softInitialWidth }, (_, slot) => {
							const isCrossoverSlot = slot === 1 && elites.length >= 2;
							const parent = isCrossoverSlot ? elites[0] : elites.length ? elites[slot % Math.min(elites.length, 4)] : undefined;
							const partner = isCrossoverSlot ? elites[1] : undefined;
							const shiftLine = archive.paradigmShift && slot >= 1
								? `[PARADIGM-SHIFT] ${archive.paradigmShift.directive}`
								: "";
							const boundLine = archive.roofline
								? `Roofline (${archive.roofline.metricName}): Hard=${archive.roofline.hardCeiling ?? "unbounded"}, Paradigm=${archive.roofline.paradigmCeiling ?? "open"}, Bottleneck=${archive.roofline.activeBottleneck}`
								: "";
							const partnerDiff = partner && os.worktrees.diffRefs
								? `\nPartner B diff:\n${os.worktrees.diffRefs(os.worktrees.baseSha, partner.branch, { maxChars: 6000 })}`
								: "";
							return spawnLeafWorkerJob({
								directorAgentId: rootDirector.agent.id,
								familyId: fallbackFam.id,
								operator: partner ? "crossover" : parent ? "mutate" : "seed",
								handle: `evo-g${gen}-s${slot + 1}`,
								baseRef: parent?.branch ?? os.worktrees.baseSha,
								parentFindingIds: partner && parent ? [parent.findingId, partner.findingId] : parent ? [parent.findingId] : undefined,
								prompt: [
									`Generation ${gen}${genDenom}, Slot ${slot + 1}/${softInitialWidth}${shiftLine ? " [PARADIGM-SHIFT]" : partner ? " [CROSSOVER]" : slot === 0 ? " [EXPLOIT]" : " [EXPLORE]"}`,
									`Goal: ${goal}`,
									rubric ? `Rubric: ${rubric}` : "",
									boundLine,
									shiftLine,
									activeSteeringNotes.length ? `Researcher Steering Note: ${activeSteeringNotes.at(-1)}` : "",
									parent ? `Parent incumbent (score=${parent.score.toFixed(4)}): ${parent.summary}` : "Starting from base repository seed.",
									partnerDiff,
									"Propose ONE concrete, testable improvement, verify strictly, and call `report_finding`.",
								].filter(Boolean).join("\n\n"),
							});
						});
						await Promise.allSettled(jobs.map((j) => j.promise));
						for (const j of jobs) activeJobs.delete(j.id);

						if (gen < softMaxFallbackWaves && !signal.aborted) {
							await os.consolidateFieldGuide?.({ mode: dreamingMode });
						}

						const ckptNotes = await runReactiveRooflineAndCheckpoint();
						if (stopRequestedByCheckpoint) break;

						const newBest = archive.bestElite()?.score ?? Number.NEGATIVE_INFINITY;
						const improved = archive.roofline?.higherIsBetter === false
							? newBest < prevBest - 1e-9
							: newBest > prevBest + 1e-9;
						if (improved || ckptNotes.includes("PARADIGM-SHIFT")) staleWaves = 0;
						else staleWaves += 1;

						if (staleWaves >= plateauLimit && archive.listElites().length > 0) {
							if (controlMode === "research" && archive.roofline && archive.roofline.hardCeiling !== null) {
								// Never silently drop a real research run with Tier-1 headroom; emit a checkpoint instead.
								await runReactiveRooflineAndCheckpoint("Stagnation reached with open Tier-1 headroom");
								if (stopRequestedByCheckpoint) break;
							} else {
								os.bus.emit(os.runId, "phase.changed", {
									from: `evolution-gen-${gen}`,
									to: "plateau-stop",
									reason: `No archive score improvement for ${staleWaves} consecutive waves`,
								});
								break;
							}
						}
					}
				}

				// 4. Unified Director Closeout Wrap-Up (NO separate closeout judge; 100% lazy-pull pointers!):
				// If root exploration ended with >= 2 distinct candidates and the Director has not yet crowned a winner
				// via `evo_nominate`, send ONE lean lazy-pull wrap-up turn to the SAME Director session under
				// `closeoutSignal` (reusing its KV cache + mounted candidate checkouts — NO upfront diff dumps!) so
				// the Director itself inspects/tests diverging behavior, merges complementary fixes if needed, and calls `evo_nominate`.
				const higherIsBetter = archive.roofline?.higherIsBetter !== false;
				const adjSig = closeoutSignal ?? os.closeoutSignal;
				const bestBeforeWrap = archive.bestElite();
				const tiedTop = archive.tiedTopElites();
				const wrapCandidates = tiedTop.length >= 2
					? tiedTop.slice(0, 4)
					: !bestBeforeWrap?.accepted
						? archive.distinctTopElites(4)
						: [];

				if (
					isRootEvolution &&
					!bestBeforeWrap?.directorPreferred &&
					wrapCandidates.length >= 2 &&
					(directorUsedEvoTools || directorLaunchedAnyFamily) &&
					!(adjSig?.aborted)
				) {
					const allScoresTied = tiedTop.length >= 2;
					const candidateLines = wrapCandidates.map((c, idx) => {
						const dir = ensureCandidateCheckout(c.branch, c.findingId);
						const stat = dir ? oneLineDiffStat(dir) : (c.diffStat.split(/\r?\n/).at(-1)?.trim() || "(unavailable)");
						return `- Candidate ${idx + 1}: finding_id=${c.findingId} (score=${c.score.toFixed(4)}, accepted=${c.accepted}, op=${c.operator}, explicit=${c.explicitlyReported !== false}, branch=${c.branch}${dir ? `, checkout=${dir}` : ""}) | ${stat}\n  Summary: ${c.summary.slice(0, 220)}`;
					});
					const wrapUpPrompt = [
						"Exploration has wrapped up. Select or synthesize the single strongest final deliverable and call `evo_nominate(finding_id, rationale)`.",
						allScoresTied
							? `WARNING: All ${wrapCandidates.length} candidates below tied at the exact same online score (${wrapCandidates[0]!.score.toFixed(4)}). The online check did NOT discriminate correctness — do NOT guess from diff size or explicit-vs-salvaged flags.`
							: `Compare the ${wrapCandidates.length} distinct candidates below.`,
						"## Final Candidates (100% lazy pointers — pull diffs via `evo_inspect_diff` or test mounted `checkout` folders on demand)",
						...candidateLines,
						"Instructions:",
						"1. Pull pairwise diffs via `evo_inspect_diff(a, compare_to_ref=b)` or test the mounted `checkout` folders directly (run workspace tests like `./.eval-exec`, `pytest`, `npm test` or a concise spec-derived differential script) on the diverging candidates.",
						"2. If one candidate strictly wins, call `evo_nominate(finding_id, rationale)` immediately and stop.",
						"3. If two candidates hold complementary fixes that neither has alone, combine them cleanly in your own worktree, verify, call `report_finding(...)`, and then call `evo_nominate(<new_finding_id>, rationale)` and stop.",
					].filter(Boolean).join("\n\n");

					os.bus.emit(os.runId, "phase.changed", {
						to: "evolution-director-wrapup",
						reason: `Director wrapping up ${wrapCandidates.length} distinct candidates under closeoutSignal`,
					});

					let needsContinuation = false;
					let avoidDriverForContinuation: string | undefined;
					if (!rootDirectorClosed) {
						try {
							const wRes = await rootDirector.runTurn(wrapUpPrompt, { signal: adjSig });
							if (wRes.finalText.trim()) directorSummary = wRes.finalText.slice(0, 800);
							if (!archive.bestElite()?.directorPreferred && (wRes.status === "failed" || !wRes.finalText.trim())) {
								needsContinuation = true;
								if (wRes.status === "completed" && !wRes.finalText.trim()) {
									avoidDriverForContinuation = rootDirector.agent.driverId;
								}
							}
						} catch {
							needsContinuation = !archive.bestElite()?.directorPreferred;
						}
					} else {
						needsContinuation = true;
					}

					// If the existing CLI session died during `session/cancel` or returned empty text without calling
					// `evo_nominate`, resume cleanly with ONE continuation Director turn under `closeoutSignal`.
					if (needsContinuation && !archive.bestElite()?.directorPreferred && !(adjSig?.aborted)) {
						await closeRootDirectorOnce();
						const hasAltDriver = Boolean(
							avoidDriverForContinuation &&
							os.router.drivers().some((d) => d.id !== avoidDriverForContinuation),
						);
						let contDirector: WorkerHandle | undefined;
						try {
							const contKey = newId("rootdir");
							const contTools = buildDirectorTools(contKey);
							contDirector = await os.spawnWorker({
								role: "planner",
								handle: "evolution-director-wrapup",
								subtreeId: ownSubtreeId,
								depth: ownDepth,
								canSpawn: false,
								allowDuringCloseout: true,
								passiveSnapshotOnExit: false,
								avoidDrivers: hasAltDriver && avoidDriverForContinuation ? [avoidDriverForContinuation] : undefined,
								cacheKeyPrefix: `${os.runId}:evolution-director-wrapup`,
								tools: contTools,
								toolScope: {
									board: "none",
									artifacts: true,
									findings: true,
									tasks: false,
									nominate: false,
									scheduler: "auto",
									skills: false,
									sidekick: false,
								},
								systemPrompt: [
									"You are the Evolution Director concluding a run after exploration closed.",
									"Verify the diverging candidate checkouts (run local tests or a targeted spec-derived differential check), optionally merge complementary fixes in your worktree + `report_finding`, then call `evo_nominate(finding_id, rationale)` and stop immediately.",
								].join("\n"),
							});
							directorHandles.set(contKey, contDirector);
							directorHandles.set(contDirector.agent.id, contDirector);
							const contPrompt = [`Goal: ${goal}`, rubric ? `Rubric: ${rubric}` : "", wrapUpPrompt].filter(Boolean).join("\n\n");
							const cRes = await contDirector.runTurn(contPrompt, { signal: adjSig });
							if (cRes.finalText.trim()) directorSummary = cRes.finalText.slice(0, 800);
						} catch {
							// Non-fatal: incumbent preservation in `archive.bestElite()` still protects the winner.
						} finally {
							if (contDirector) directorHandles.delete(contDirector.agent.id);
							await contDirector?.close().catch(() => {});
						}
					}
				}

				unsubLiveArchive();

				const best = archive.bestElite();
				const trustBest = os.trust.bestVerifiedFinding(os.runId);
				const trustBestScore = trustBest?.finding.score ?? trustBest?.finding.confidence;
				const pickTrustOverArchive = Boolean(
					trustBest &&
					(!best ||
						!best.accepted ||
						(typeof trustBestScore === "number" &&
							Number.isFinite(trustBestScore) &&
							(higherIsBetter ? trustBestScore > best.score + 1e-9 : trustBestScore < best.score - 1e-9))),
				);

				if (pickTrustOverArchive && trustBest) {
					os.nominate(trustBest.finding.id, trustBest.revision, false);
					return {
						status: signal.aborted ? "stopped" : "done",
						summary: `Evolution v4 completed: ${archive.listFamilies().length} families, ${archive.listElites().length} archive elites, nominated best verified ${trustBest.finding.id}${typeof trustBestScore === "number" ? ` (score=${trustBestScore.toFixed(4)})` : ""}${checkpointStopReason ? ` [${checkpointStopReason}]` : ""}. ${directorSummary}`.trim(),
						nominatedFindingId: trustBest.finding.id,
						nominatedRevision: trustBest.revision,
					};
				}

				if (best && best.accepted) {
					os.nominate(best.findingId, best.revision);
					return {
						status: signal.aborted ? "stopped" : "done",
						summary: `Evolution v4 completed: ${archive.listFamilies().length} families, ${archive.listElites().length} archive elites, best=${best.findingId} (score=${best.score.toFixed(4)})${checkpointStopReason ? ` [${checkpointStopReason}]` : ""}. ${directorSummary}`.trim(),
						nominatedFindingId: best.findingId,
						nominatedRevision: best.revision,
					};
				}

				return {
					status: signal.aborted ? "stopped" : "done",
					summary: `Evolution v4 completed: ${archive.listFamilies().length} families, ${archive.listElites().length} archive entries. ${directorSummary}`.trim(),
				};
			} finally {
				unregisterFamilyResolver?.();
				unsubLiveArchive();
				await closeRootDirectorOnce();
				for (const refPath of candidateCheckouts.values()) {
					try {
						os.worktrees.remove(refPath);
					} catch {
						// Best-effort cleanup.
					}
				}
				candidateCheckouts.clear();
			}
		},
	};
}
