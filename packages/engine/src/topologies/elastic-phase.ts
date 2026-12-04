import { type JsonSchema, type SwarmOsApi, type TopologyOutcome, type TopologyPlugin } from "@one-piece/core";
import { IntegrationPipeline } from "../integration.ts";
import type { SubstrateSeatConfig } from "./substrate-peers.ts";

export interface ElasticPhaseOptions {
	/** Wide-phase parallel worker count (default 3). */
	peers?: number;
	/** Max workers alias for adapter compatibility. */
	maxWorkers?: number;
	/** Optional per-seat configs for privately sharded tasks (skips Phase-1 planner). */
	seatConfigs?: readonly SubstrateSeatConfig[];
	/** Disable Phase-3 context reset / dreaming for ablation studies (default true). */
	enableDreaming?: boolean;
	/** Disable Phase-4 semantic repair for ablation studies (default true). */
	enableSemanticRepair?: boolean;
	/** Allow Scout and Wide-Phase lane leads to recursively spawn child planners/workers (`spawn_agents`) and nested sub-topologies (`spawn_topology`) (default false; always enabled under `adaptive`). */
	recursive?: boolean;
}

const PARTITION_SCHEMA: JsonSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		lanes: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					title: { type: "string" },
					description: { type: "string" },
					owned_paths: { type: "array", items: { type: "string" } },
					cross_contracts: { type: "array", items: { type: "string" } },
				},
				required: ["title", "description", "owned_paths", "cross_contracts"],
			},
		},
	},
	required: ["lanes"],
};

interface ExploreLane {
	title: string;
	description: string;
	owned_paths?: string[];
	cross_contracts?: string[];
}

function tryParseLanes(raw: string): ExploreLane[] | undefined {
	try {
		const obj = JSON.parse(raw) as { lanes?: unknown[] };
		if (!Array.isArray(obj?.lanes) || !obj.lanes.length) return undefined;
		const valid = obj.lanes
			.filter((l): l is Record<string, unknown> => Boolean(l && typeof l === "object"))
			.filter((l) => typeof l.title === "string" && typeof l.description === "string")
			.map((l) => ({
				title: String(l.title),
				description: String(l.description),
				owned_paths: Array.isArray(l.owned_paths) ? l.owned_paths.filter((p): p is string => typeof p === "string") : undefined,
				cross_contracts: Array.isArray(l.cross_contracts)
					? l.cross_contracts.filter((c): c is string => typeof c === "string")
					: undefined,
			}));
		return valid.length ? valid : undefined;
	} catch {
		return undefined;
	}
}

function extractExploreLanes(text: string, maxLanes: number): ExploreLane[] | undefined {
	const direct = tryParseLanes(text.trim());
	if (direct) return direct.slice(0, maxLanes);
	for (const m of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
		const found = tryParseLanes(m[1]!.trim());
		if (found) return found.slice(0, maxLanes);
	}
	for (let i = 0; i < text.length; i++) {
		if (text[i] !== "{") continue;
		let depth = 0;
		let inStr = false;
		let esc = false;
		for (let j = i; j < text.length; j++) {
			const ch = text[j]!;
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') inStr = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					const found = tryParseLanes(text.slice(i, j + 1));
					if (found) return found.slice(0, maxLanes);
					break;
				}
			}
		}
	}
	return undefined;
}

function parseExploreLanes(text: string, goal: string, maxLanes: number): ExploreLane[] {
	return extractExploreLanes(text, maxLanes) ?? [{ title: "Full implementation", description: goal }];
}

/**
 * Flagship Elastic Dynamic Phase-Switching Topology (Exp 2 Frontier):
 * Dynamically changes swarm width N(t) and orchestration mode across 4 clean phases:
 *   Phase 1 (N=1, Scout): Zero-token Field Guide + lean planner partitions work & cross-module contracts
 *                         (skipped automatically on sharded tasks with explicit seatConfigs).
 *   Phase 2 (N=K, Wide Explore): K parallel peers in isolated git worktrees over Board v2 + KV-identical static prompts.
 *   Phase 3 (N=0, Dream & Context Reset): Close exploration workers, distill discoveries/failures into <=80-line Field Guide.
 *   Phase 4 (N=1, Verified Trunk Assembly & Semantic Repair): Mechanically assemble branches onto trunk, resolve git
 *                         conflicts impartially, verify trunk, and auto-repair semantic interference before nominating.
 */
export function elasticPhaseTopology(opts: ElasticPhaseOptions = {}): TopologyPlugin {
	const targetPeers = Math.max(2, opts.peers ?? opts.maxWorkers ?? opts.seatConfigs?.length ?? 3);
	const enableDreaming = opts.enableDreaming ?? true;
	const enableSemanticRepair = opts.enableSemanticRepair ?? true;
	const recursive = opts.recursive ?? false;

	return {
		name: "elastic-phase",
		description: "Dynamic N(t) phase-switching: Scout (N=1) -> Wide Parallel Explore (N=K, optionally recursive) -> Dream & Reset -> Narrow Verified Integration & Semantic Repair (N=1).",
		async run(os: SwarmOsApi, { goal, rubric, signal, closeoutSignal }): Promise<TopologyOutcome> {
			const hasSeatConfigs = Boolean(opts.seatConfigs && opts.seatConfigs.length > 0);
			const preExistingAgentIds = new Set(os.store.list("agents", { runId: os.runId }).map((a) => a.id));
			const baseDepth = os.depth ?? 0;
			const scoutSubtree = os.subtreeId ? `${os.subtreeId}/scout` : "scout";
			let lanes: ExploreLane[] = [];
			let scoutHandledDirectly = false;

			const peerBranches: Array<{
				handle: string;
				laneIdx?: number;
				agentId: string;
				driverId: string;
				branch?: string;
				bestScore: number;
				accepted: number;
				summary: string;
			}> = [];
			const seenBranches = new Set<string>();
			const laneSubtrees: Array<{ laneIdx: number; subtreeId: string }> = [];

			const collectDescendantBranches = (): number => {
				const allAgents = os.store.list("agents", { runId: os.runId });
				const allFindings = os.store.list("findings", { runId: os.runId });
				let added = 0;
				for (const ag of allAgents) {
					if (preExistingAgentIds.has(ag.id)) continue;
					if (ag.role === "integrator" || ag.role === "reviewer" || ag.role === "explorer") continue;
					if (!ag.branch || seenBranches.has(ag.branch)) continue;
					if (os.subtreeId && ag.subtreeId && ag.subtreeId !== os.subtreeId && !ag.subtreeId.startsWith(`${os.subtreeId}/`)) {
						continue;
					}
					const headSha = ag.workspace ? os.worktrees.headSha(ag.workspace) : undefined;
					const hasDiff = headSha
						? headSha !== os.worktrees.baseSha
						: Boolean(os.worktrees.diffRefs?.(os.worktrees.baseSha, ag.branch, { maxChars: 64 }).trim());
					if (!hasDiff) continue;
					seenBranches.add(ag.branch);
					const agFindings = allFindings.filter((f) => f.authorAgentId === ag.id);
					const bestScore = agFindings.reduce((m, f) => Math.max(m, f.score ?? f.confidence ?? 0), -Infinity);
					const accepted = agFindings.some((f) => f.status === "accepted") ? 1 : 0;
					const matchedLane = ag.subtreeId
						? laneSubtrees.find((lt) => ag.subtreeId === lt.subtreeId || ag.subtreeId!.startsWith(`${lt.subtreeId}/`))
						: undefined;
					peerBranches.push({
						handle: ag.handle,
						...(matchedLane !== undefined ? { laneIdx: matchedLane.laneIdx } : {}),
						agentId: ag.id,
						driverId: ag.driverId,
						branch: ag.branch,
						bestScore,
						accepted,
						summary: ag.summary?.slice(0, 400) ?? "",
					});
					added += 1;
				}
				return added;
			};

			// --- Phase 1: Scout & Contract Partition (N=1, skipped on pre-sharded tasks) ---
			if ((await os.waitIfPaused?.(signal)) === "coalescing") {
				return { status: "stopped", summary: "Elastic-Phase coalesced before scouting." };
			}
			if (!hasSeatConfigs && !signal.aborted && !os.isInCloseoutReserve()) {
				os.bus.emit(os.runId, "phase.changed", { to: "elastic-scout", reason: `Scouting & partitioning into <= ${targetPeers} parallel lanes${recursive ? " (recursive)" : ""}` });
				const scout = await os.spawnWorker({
					role: "planner",
					handle: "scout",
					subtreeId: scoutSubtree,
					depth: baseDepth,
					readOnly: !recursive,
					canSpawn: recursive,
					requireOutputSchema: !recursive,
					cacheKeyPrefix: `${os.runId}:elastic-scout`,
					toolScope: {
						board: "read-write",
						defaultChannel: "swarm",
						defaultPostVisibility: "global",
						subtreeId: scoutSubtree,
						artifacts: true,
						findings: false,
						tasks: false,
						nominate: false,
						scheduler: recursive ? "auto" : "never",
						skills: false,
						canSpawn: recursive,
						spawnAgents: recursive,
						spawnTopology: recursive,
					},
					systemPrompt: [
						"You are a fast Scout & Architect for an elastic-phase swarm.",
						"Be FAST (read ONLY the spec doc like SPEC.md / FEATURES.md / TASK.md — the Field Guide already lists the repo layout).",
						"Identify cross-module invariants/contracts that parallel workers must preserve so merged code won't break, and partition the goal into clean parallel lanes immediately.",
						recursive
							? "You also have recursive spawning tools (`spawn_agents` + `await_agents` and `spawn_topology`) if you want to delegate specialized subproblems or nested sub-topologies directly; otherwise return the JSON lane partition for Phase 2 (where each lane lead can also spawn recursively)."
							: "",
						"If any shell command or lookup is restricted, DO NOT abort — still return your best JSON partition from the spec/files you read.",
						'Respond ONLY with JSON: {"lanes":[{"title":"...","description":"...","owned_paths":["..."],"cross_contracts":["..."]}]}',
					].filter(Boolean).join("\n"),
				});
				try {
					const scoutPrompt = [
						`Goal: ${goal}`,
						rubric ? `Rubric: ${rubric}` : "",
						`Read the spec quickly (at most 2 file reads) and partition into 2 to ${targetPeers} disjoint parallel lanes with explicit cross_contracts (invariants every lane must preserve).`,
					].filter(Boolean).join("\n\n");
					const res = await scout.runTurn(scoutPrompt, {
						signal,
						...(recursive ? {} : { outputSchema: PARTITION_SCHEMA }),
					});
					if (recursive) {
						os.worktrees.commitWip(scout.workspace, "elastic(scout)");
					}
					const extracted = extractExploreLanes(res.finalText, targetPeers);
					const scoutCommits = recursive ? collectDescendantBranches() : 0;
					if (extracted) {
						lanes = extracted;
					} else if (recursive && scoutCommits > 0) {
						lanes = [];
						scoutHandledDirectly = true;
					} else {
						lanes = parseExploreLanes(res.finalText, goal, targetPeers);
					}
					const contracts = [...new Set(lanes.flatMap((l) => l.cross_contracts ?? []))];
					if (contracts.length) {
						os.board.publish({
							runId: os.runId,
							authorAgentId: scout.agent.id,
							authorHandle: "scout",
							topic: "cross-contracts",
							kind: "hypothesis",
							summary: `Shared cross-module invariants (${contracts.length})`,
							body: contracts.map((c, i) => `${i + 1}. ${c}`).join("\n"),
						});
					}
				} finally {
					await scout.close();
				}
				if (enableDreaming) await os.consolidateFieldGuide?.();
			}

			// --- Phase 2: Wide Parallel Exploration (N = K) ---
			if ((await os.waitIfPaused?.(signal)) === "coalescing") {
				return { status: "stopped", summary: "Elastic-Phase coalesced before wide exploration." };
			}
			const wideCount = scoutHandledDirectly ? 0 : hasSeatConfigs ? opts.seatConfigs!.length : Math.max(1, lanes.length);
			if (wideCount > 0) {
				os.bus.emit(os.runId, "phase.changed", {
					from: hasSeatConfigs ? undefined : "elastic-scout",
					to: "elastic-wide-explore",
					reason: `Launching ${wideCount} parallel isolated exploration ${recursive ? "recursive lane planners" : "workers"}`,
				});

				const workers = await Promise.all(
					Array.from({ length: wideCount }, (_, idx) => {
						const seatCfg = opts.seatConfigs?.[idx];
						const lane = lanes[idx];
						const handle = seatCfg?.handle ?? `lane-${idx + 1}`;
						const laneSubtree = os.subtreeId ? `${os.subtreeId}/${handle}` : handle;
						laneSubtrees.push({ laneIdx: idx, subtreeId: laneSubtree });
						const task = lane
							? os.createTask({
								title: lane.title,
								description: lane.description,
								ownedPaths: lane.owned_paths,
								acceptanceCriteria: lane.cross_contracts,
								createdBy: "scout",
							})
							: undefined;
						const sharedScope = {
							board: "read-write" as const,
							defaultChannel: "swarm",
							artifacts: true,
							// When running multiple parallel lanes, individual 1/K branches are partial;
							// hide report_finding so lanes never pollute findings or waste turns on partial rejections —
							// Phase 4 integrated trunk assembly owns deliverable verification & nomination.
							findings: wideCount <= 1 && !hasSeatConfigs,
							tasks: false,
							nominate: false,
							scheduler: "auto" as const,
							...(recursive ? { subtreeId: laneSubtree, defaultPostVisibility: "global" as const } : {}),
						};
						const baseReq = {
							handle,
							taskId: task?.id,
							...(recursive ? { subtreeId: laneSubtree, depth: baseDepth } : {}),
							deniedReadPaths: seatCfg?.deniedReadPaths,
							cacheKeyPrefix: `${os.runId}:elastic-worker`,
							systemPrompt: [
								recursive
									? "You are a recursive lane lead in the Wide Exploration phase of an elastic swarm."
									: "You are a focused specialist engineer in the Wide Exploration phase of an elastic swarm.",
								"Work cleanly in your isolated git worktree, share key contracts/discoveries/blockers on `#swarm` via Swarm Reddit (`board_post` with flair `kind`, `board_react` to endorse helpful peer posts, `board_wait` when waiting for sibling data, `swarm_users` + `dm_send`/`dm_inbox` for private 1:1 questions), preserve all cross-module invariants, verify locally, and exit cleanly.",
								recursive
									? "For straightforward lanes, implement directly; for complex or multi-part lanes, you may recursively spawn child `planner`/`worker` agents via `spawn_agents` + `await_agents` or compose any nested sub-topology via `spawn_topology` (all committed branches in your subtree are assembled in Phase 4)."
									: "",
							].filter(Boolean).join("\n"),
						};
						return recursive
							? os.spawnWorker({
								...baseReq,
								role: "planner",
								canSpawn: true,
								preferInProcess: false,
								preferFastOrchestrator: false,
								toolScope: { ...sharedScope, canSpawn: true, spawnAgents: true, spawnTopology: true },
							})
							: os.spawnWorker({
								...baseReq,
								role: "worker",
								canSpawn: false,
								toolScope: sharedScope,
							});
					}),
				);

				try {
					await Promise.all(
						workers.map(async (worker, idx) => {
							if (signal.aborted) return;
							const seatCfg = opts.seatConfigs?.[idx];
							const lane = lanes[idx];
							const pulse = os.board.digest(os.runId);
							const prompt = seatCfg?.seatPrompt
								? [
									`Goal: ${goal}`,
									rubric ? `Rubric: ${rubric}` : "",
									`You are ${worker.agent.handle} (${idx + 1}/${wideCount}).`,
									pulse,
									seatCfg.seatPrompt,
								].filter(Boolean).join("\n\n")
								: [
									`Goal: ${goal}`,
									rubric ? `Rubric: ${rubric}` : "",
									`Lane ${idx + 1}/${wideCount}: ${lane?.title ?? "Implement goal"}`,
									lane?.description ?? goal,
									lane?.owned_paths?.length ? `Owned paths (avoid unnecessary edits outside): ${lane.owned_paths.join(", ")}` : "",
									lane?.cross_contracts?.length
										? `Cross-module contracts to preserve:\n${lane.cross_contracts.map((c) => `- ${c}`).join("\n")}`
										: "",
									pulse,
									recursive
										? "Implement your lane cleanly (or recursively delegate complex subproblems via `spawn_agents` / `spawn_topology` + `await_agents`), coordinate interfaces on the board if needed, run tests, and finish promptly so Phase 4 trunk assembly verifies the integrated codebase."
										: "Implement your lane cleanly, coordinate interfaces on the board if needed, run tests, and finish promptly so Phase 4 trunk assembly verifies the integrated codebase.",
								].filter(Boolean).join("\n\n");

							const res = await worker.runTurn(prompt, { signal });
							os.worktrees.commitWip(worker.workspace, `elastic(${worker.agent.handle})`);
							const headSha = os.worktrees.headSha(worker.workspace);
							const hasCommits = Boolean(worker.branch && headSha && headSha !== os.worktrees.baseSha);

							const workerFindings = os.store.list("findings", { runId: os.runId }).filter((f) => f.authorAgentId === worker.agent.id);
							if (!workerFindings.length && res.status === "completed" && hasCommits && wideCount <= 1 && !hasSeatConfigs && !signal.aborted) {
								const f = await os.trust.submitFinding(
									{
										agentId: worker.agent.id,
										driverId: worker.agent.driverId,
										workspace: worker.workspace,
										claim: `${worker.agent.handle}: ${lane?.title ?? goal.slice(0, 80)}`,
										summary: res.finalText.slice(0, 1000) || "Lane completed.",
										level: "empirical",
									},
									signal,
								);
								workerFindings.push(f);
							}

							const bestScore = workerFindings.reduce((m, f) => Math.max(m, f.score ?? f.confidence ?? 0), -Infinity);
							const accepted = workerFindings.some((f) => f.status === "accepted") ? 1 : 0;
							if (hasCommits && worker.branch) {
								seenBranches.add(worker.branch);
								peerBranches.push({
									handle: worker.agent.handle,
									laneIdx: idx,
									agentId: worker.agent.id,
									driverId: worker.agent.driverId,
									branch: worker.branch,
									bestScore,
									accepted,
									summary: res.finalText.slice(0, 400),
								});
							} else if (!hasSeatConfigs && res.status === "interrupted" && !signal.aborted) {
								os.bus.emit(
									os.runId,
									"agent.stalled",
									{
										agentId: worker.agent.id,
										reason: `Wide lane ${worker.agent.handle} timed out with zero committed edits (${worker.agent.driverId})`,
									},
									worker.agent.id,
								);
							}
						}),
					);
				} finally {
					// --- Phase 3: Context Reset (close all wide-phase workers) + Wave-Boundary Dreaming ---
					await Promise.allSettled(workers.map((w) => w.close()));
				}
			}

			if (recursive) {
				collectDescendantBranches();
			}

			if (enableDreaming && !signal.aborted) {
				os.bus.emit(os.runId, "phase.changed", {
					from: "elastic-wide-explore",
					to: "elastic-dream-reset",
					reason: "Consolidating Field Guide and resetting worker contexts before narrow integration",
				});
				await os.consolidateFieldGuide?.();
			}

			// --- Phase 4: Narrow Single-Writer Trunk Assembly, Conflict Resolution & Semantic Repair (N=1) ---
			// Delegates to shared OS IntegrationPipeline using closeoutSignal so mechanical Git assembly
			// ALWAYS runs even if workSignal aborted late exploration turns.
			let mergedCount = 0;
			let conflictCount = 0;
			let resolvedConflicts = 0;
			let trunkAccepted = false;

			if (peerBranches.length === 0 && !hasSeatConfigs && enableSemanticRepair && !signal.aborted && !os.isInCloseoutReserve()) {
				// All wide-exploration lanes exited with zero committed edits (e.g. a slow driver stalled).
				// Run a single focused Phase-4 completion pass directly on trunk so remaining budget is not wasted.
				os.bus.emit(os.runId, "phase.changed", {
					from: enableDreaming ? "elastic-dream-reset" : "elastic-wide-explore",
					to: "elastic-narrow-integrate",
					reason: "0 committed wide-lane branches; running direct Phase-4 trunk completion pass",
				});
				const integration = os.integration ?? new IntegrationPipeline(os);
				const completion = await integration.runCompletionPass({
					goal,
					actorName: "elastic-trunk",
					handle: "elastic-integrator",
					cachePrefix: `${os.runId}:elastic-repair`,
					failReason: `All ${wideCount} wide-exploration lane(s) exited with zero committed edits.`,
					missingLaneSummaries: lanes.map((l, idx) => `- lane-${idx + 1}: ${l.title} — ${l.description}`),
					baseSha: os.worktrees.baseSha,
					consolidateBefore: false,
					signal,
					closeoutSignal: closeoutSignal ?? os.closeoutSignal,
				});
				if (completion.finding?.status === "accepted") {
					trunkAccepted = true;
					const rev = completion.finding.submissions.at(-1)?.revision ?? 1;
					os.nominate(completion.finding.id, rev, false);
				}
			} else if (peerBranches.length > 0) {
				os.bus.emit(os.runId, "phase.changed", {
					from: enableDreaming ? "elastic-dream-reset" : "elastic-wide-explore",
					to: "elastic-narrow-integrate",
					reason: `Assembling ${peerBranches.length} committed branches onto isolated trunk`,
				});

				const integration = os.integration ?? new IntegrationPipeline(os);
				const assembled = await integration.assembleBranches({
					branches: peerBranches
						.filter((b): b is typeof b & { branch: string } => Boolean(b.branch))
						.map((b) => ({
							handle: b.handle,
							branch: b.branch,
							agentId: b.agentId,
							driverId: b.driverId,
							laneIdx: b.laneIdx,
							bestScore: b.bestScore,
							accepted: b.accepted,
							summary: b.summary,
						})),
					goal,
					actorName: "elastic-trunk",
					cachePrefix: `${os.runId}:elastic`,
					totalExpectedBranches: peerBranches.length,
					enableConflictResolution: true,
					// Completion/repair pass below handles BOTH semantic failure AND missing planned lanes in one pass.
					enableSemanticRepair: false,
					signal,
					closeoutSignal: closeoutSignal ?? os.closeoutSignal,
				});

				mergedCount = assembled.mergedCount;
				conflictCount = assembled.conflictCount;
				resolvedConflicts = assembled.resolvedConflicts;
				let trunkFinding = assembled.trunkFinding;

				if (trunkFinding) {
					const missingLanes = !hasSeatConfigs
						? lanes
							.map((lane, idx) => ({ lane, idx }))
							.filter(({ idx }) => !assembled.mergedLaneIndices.has(idx))
						: [];
					const needsRepairOrCompletion =
						trunkFinding.status !== "accepted" || missingLanes.length > 0;

					if (enableSemanticRepair && os.trust.verifier && needsRepairOrCompletion && !signal.aborted) {
						const failReason =
							trunkFinding.status !== "accepted"
								? (trunkFinding.rounds.at(-1)?.message ?? "Executable verifier rejected assembled trunk")
								: `${missingLanes.length}/${lanes.length} planned lanes did not land on trunk: ${missingLanes.map((m) => `lane-${m.idx + 1} (${m.lane.title})`).join(", ")}`;
						const completion = await integration.runCompletionPass({
							goal,
							actorName: "elastic-trunk",
							handle: "elastic-integrator",
							cachePrefix: `${os.runId}:elastic-repair`,
							failReason,
							missingLaneSummaries: missingLanes.map((m) => `- lane-${m.idx + 1}: ${m.lane.title} — ${m.lane.description}`),
							previousFinding: trunkFinding,
							baseSha: assembled.bestGreenSha,
							consolidateBefore: enableDreaming,
							signal,
							closeoutSignal: closeoutSignal ?? os.closeoutSignal,
						});
						if (completion.finding) trunkFinding = completion.finding;
						os.bus.emit(os.runId, "peer.trunk_repaired", {
							reason: failReason.slice(0, 300),
							repaired: completion.accepted && completion.improved,
							commitSha: completion.improved ? completion.bestGreenSha : undefined,
						}, "elastic-trunk");
					}

					if (trunkFinding.status === "accepted") {
						trunkAccepted = true;
						const rev = trunkFinding.submissions.at(-1)?.revision ?? 1;
						os.nominate(trunkFinding.id, rev, false);
					}
				}
			}

			const best = os.trust.bestVerifiedFinding(os.runId);
			const status = signal.aborted ? "stopped" : best || mergedCount > 0 ? "done" : "failed";
			const summary = `Elastic-Phase (wide=${wideCount}, merged=${mergedCount}, conflicts=${resolvedConflicts}/${conflictCount}, trunkAccepted=${trunkAccepted}).`;
			if (best) {
				return {
					status,
					summary,
					nominatedFindingId: best.finding.id,
					nominatedRevision: best.revision,
				};
			}
			return { status, summary };
		},
	};
}
