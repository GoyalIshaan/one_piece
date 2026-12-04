import type { SwarmOsApi, TopologyOutcome, TopologyPlugin } from "@one-piece/core";
import { IntegrationPipeline } from "../integration.ts";

export interface SubstrateSeatConfig {
	handle?: string;
	seatPrompt?: string;
	deniedReadPaths?: readonly string[];
}

export interface SubstratePeersOptions {
	peers?: number;
	rounds?: number;
	seatConfigs?: readonly SubstrateSeatConfig[];
	/** Automatically run a 1-turn semantic repair integrator if assembled trunk fails verification (default true). */
	enableSemanticRepair?: boolean;
	/** Allow peers to act as Planner-capable peers that can dynamically spawn child Planners/Workers (default false for classic flat peers). */
	allowPeerSpawning?: boolean;
	/** Alias for `allowPeerSpawning` for uniform recursive option across topologies (always enabled under `adaptive`). */
	recursive?: boolean;
}

/**
 * Native ScaleMAS Bounded-Substrate Peer Topology (Swarm Reddit + Option A Trunk Assembly):
 * - N flat peers work in isolated git worktrees (with optional per-seat Seatbelt shard isolation).
 * - Peers coordinate over Swarm Reddit (`board_post` with flairs, `board_react`, `board_edit`,
 *   `board_search`, `board_visit`, `board_wait`, `swarm_users`, and private `dm_send`/`dm_inbox`)
 *   with KV-cache-safe byte-identical static system prompts and 1-line dynamic Board Pulses per turn.
 * - At closeout, non-conflicting committed peer branches are assembled onto isolated `trunk`
 *   (highest verified score first), with an impartial 1-turn `integrator` conflict-resolver fallback
 *   whenever overlapping peer edits hit a git conflict.
 */
export function substratePeersTopology(opts: SubstratePeersOptions = {}): TopologyPlugin {
	const peerCount = Math.max(2, opts.peers ?? opts.seatConfigs?.length ?? 3);
	const rounds = Math.max(1, opts.rounds ?? 2);
	const enableSemanticRepair = opts.enableSemanticRepair ?? true;

	return {
		name: "substrate-peers",
		description: "Flat peer swarm coordinating via Swarm Reddit (#swarm, Users directory, private DMs) in isolated worktrees with verified trunk assembly.",
		async run(os: SwarmOsApi, { goal, rubric, signal, closeoutSignal }): Promise<TopologyOutcome> {
			os.bus.emit(os.runId, "phase.changed", { to: "peer-explore", reason: `Launching ${peerCount} peers over Swarm Reddit #swarm substrate` });

			const isSharded = Boolean(opts.seatConfigs && opts.seatConfigs.length > 0);
			const peerSpawning = Boolean(opts.allowPeerSpawning || opts.recursive);
			const preExistingAgentIds = new Set(os.store.list("agents", { runId: os.runId }).map((a) => a.id));
			const baseDepth = os.depth ?? 0;
			const peerSubtrees: Array<{ laneIdx: number; subtreeId: string }> = [];
			const handles = await Promise.all(
				Array.from({ length: peerCount }, (_, idx) => {
					const seatCfg = opts.seatConfigs?.[idx];
					const peerHandle = seatCfg?.handle ?? `peer-${idx + 1}`;
					const peerSubtree = os.subtreeId ? `${os.subtreeId}/${peerHandle}` : peerHandle;
					if (peerSpawning) peerSubtrees.push({ laneIdx: idx, subtreeId: peerSubtree });
					const baseReq = {
						handle: peerHandle,
						// Strictly flat #swarm board when peerSpawning is false (zero artificial per-peer subtree hierarchy!)
						...(peerSpawning ? { subtreeId: peerSubtree } : {}),
						depth: baseDepth,
						deniedReadPaths: seatCfg?.deniedReadPaths,
						cacheKeyPrefix: `${os.runId}:substrate-peer`,
						systemPrompt: [
							peerSpawning
								? "You are a recursive peer lead in a substrate swarm working in an isolated git worktree."
								: "You are a peer engineer in a flat substrate swarm working in an isolated git worktree.",
							"Coordinate cleanly with peers via Swarm Reddit (`#swarm` message board, Users directory, and private DMs):",
							"- `board_post(text, title?, kind?, channel?, topic?, reply_to?, quote_post_id?, references?)` to publish results with flair (`discovery`, `hypothesis`, `blocker`, `dead_end`, `question`, `update`), reply in a thread, or quote/build on a peer's post.",
							"- `board_react(post_id, reaction)` to endorse (`useful`, `confirm`) or flag (`dispute`) a peer post without thread clutter.",
							"- `board_edit(post_id, text?, outdated?, reason?)` to update a post or mark an obsolete claim outdated.",
							"- `board_search(query?, channel?, topic?, kind?, sort?, after?)` to read peer notes (omit query to browse `new`/`hot`/`top` posts + topics).",
							"- `board_wait(channel?, topic?, kind?, after?, min_posts?, timeout_seconds?)` to wait reactively (up to 25s, zero polling) for peers to publish.",
							"- `board_visit(post_id)` to read full untruncated posts, reactions, and replies.",
							"- `swarm_users()` to see active teammates and their `@handles`, and `dm_send`/`dm_inbox` for private 1:1 messages away from `#swarm`.",
							peerSpawning
								? "For complex subproblems, you may also recursively spawn child `planner`/`worker` agents via `spawn_agents` + `await_agents` or compose any nested sub-topology via `spawn_topology` (all committed branches in your subtree are assembled onto trunk at closeout)."
								: "",
							isSharded
								? "Quote or reply to useful peer post IDs via `quote_post_id` / `reply_to`, write ONLY your seat deliverable cleanly, and exit once verified — trunk assembly verifies the combined N-seat output."
								: "Quote or reply to useful peer post IDs via `quote_post_id` / `reply_to`, avoid overwriting peers' files unnecessarily, and call `report_finding` when your worktree has a verified deliverable.",
						].filter(Boolean).join("\n"),
					};
					const sharedScope = {
						board: "read-write" as const,
						defaultChannel: "swarm",
						artifacts: true,
						// On privately sharded tasks, a single 1/N seat cannot satisfy the full N-seat verifier;
						// hide report_finding so peers don't waste turns retrying partial rejections before trunk assembly.
						findings: !isSharded,
						tasks: false,
						nominate: false,
						scheduler: "auto" as const,
						...(peerSpawning ? { subtreeId: peerSubtree } : {}),
						defaultPostVisibility: "global" as const,
					};
					return peerSpawning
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
							toolScope: { ...sharedScope, canSpawn: false, spawnAgents: false, spawnTopology: false },
						});
				}),
			);

			try {
				for (let round = 1; round <= rounds; round++) {
					const gate = await os.waitIfPaused?.(signal);
					if (gate === "coalescing" || signal.aborted || os.isInCloseoutReserve()) break;
					await Promise.all(
						handles.map(async (worker, idx) => {
							const seatCfg = opts.seatConfigs?.[idx];
							const handle = worker.agent.handle;
							const pulse = os.board.digest(os.runId, { channel: "swarm" });
							const rubricLine = rubric ? `Rubric: ${rubric}` : "";
							const seatLine = seatCfg?.seatPrompt ? seatCfg.seatPrompt : "";
							const prompt = seatLine
								? [
									round === 1 ? `Goal: ${goal}` : `Round ${round}/${rounds} (${handle}, Peer #${idx + 1} of ${peerCount}):`,
									round === 1 ? rubricLine : "",
									round === 1 ? `You are ${handle} (Peer #${idx + 1} of ${peerCount}).` : "",
									pulse,
									seatLine,
								].filter(Boolean).join("\n\n")
								: round === 1
									? [
										`Goal: ${goal}`,
										rubricLine,
										`You are ${handle} (Peer #${idx + 1} of ${peerCount}).`,
										pulse,
										"Coordinate on `#swarm` via `board_post` + `board_wait` / `board_search`. Post your local findings/subtotals promptly so peers can build on them, wait for needed peer inputs with `board_wait(min_posts=...)` if peers are still computing, write your deliverable cleanly in your worktree, and call `report_finding` when ready.",
									].filter(Boolean).join("\n\n")
									: [
										`Round ${round}/${rounds} (${handle}, Peer #${idx + 1} of ${peerCount}):`,
										pulse,
										"Check the latest `#swarm` updates with `board_search` (or `board_wait` if any peer is still posting), finalize your deliverable in your worktree using all verified peer inputs, and submit via `report_finding`.",
									].filter(Boolean).join("\n\n");
							const res = await worker.runTurn(prompt, { signal });
							os.worktrees.commitWip(worker.workspace, `${handle} round ${round}`);
							const hasFinding = os.store.list("findings", { runId: os.runId }).some((f) => f.authorAgentId === worker.agent.id);
							if (!isSharded && !hasFinding && round === rounds && res.status === "completed") {
								await os.trust.submitFinding(
									{
										agentId: worker.agent.id,
										driverId: worker.agent.driverId,
										workspace: worker.workspace,
										claim: `${handle} solution for: ${goal.slice(0, 100)}`,
										summary: res.finalText.slice(0, 1200) || "Peer completed work.",
										level: "empirical",
									},
									signal,
								);
							}
						}),
					);
					// Wave-boundary dreaming: consolidate discoveries & failure receipts between rounds.
					if (round < rounds && !signal.aborted) {
						await os.consolidateFieldGuide?.();
					}
				}

				// Closeout Option A: delegate mechanical Git assembly, conflict resolution, and semantic repair
				// to the shared OS IntegrationPipeline (always runs under closeoutSignal even after work abort).
				os.bus.emit(os.runId, "phase.changed", { to: "trunk-assembly", reason: "Assembling committed peer branches onto trunk" });
				const findings = os.store.list("findings", { runId: os.runId });
				const seenBranches = new Set<string>();
				const peerCandidates: Array<{
					handle: string;
					branch: string;
					agentId: string;
					driverId: string;
					laneIdx?: number;
					bestScore: number;
					accepted: number;
				}> = [];
				for (let idx = 0; idx < handles.length; idx++) {
					const worker = handles[idx]!;
					os.worktrees.commitWip(worker.workspace, `${worker.agent.handle} final`);
					const headSha = os.worktrees.headSha(worker.workspace);
					const hasCommits = Boolean(worker.branch && headSha && headSha !== os.worktrees.baseSha);
					if (!hasCommits || !worker.branch || seenBranches.has(worker.branch)) continue;
					seenBranches.add(worker.branch);
					const peerFindings = findings.filter((f) => f.authorAgentId === worker.agent.id);
					const bestScore = peerFindings.reduce((max, f) => Math.max(max, f.score ?? f.confidence ?? 0), -Infinity);
					const accepted = peerFindings.some((f) => f.status === "accepted") ? 1 : 0;
					peerCandidates.push({
						handle: worker.agent.handle,
						branch: worker.branch,
						agentId: worker.agent.id,
						driverId: worker.agent.driverId,
						laneIdx: idx,
						bestScore,
						accepted,
					});
				}
				if (peerSpawning) {
					for (const ag of os.store.list("agents", { runId: os.runId })) {
						if (preExistingAgentIds.has(ag.id) || !ag.branch || seenBranches.has(ag.branch)) continue;
						if (ag.role === "integrator" || ag.role === "reviewer" || ag.role === "explorer") continue;
						const matched = ag.subtreeId
							? peerSubtrees.find((ps) => ag.subtreeId === ps.subtreeId || ag.subtreeId!.startsWith(`${ps.subtreeId}/`))
							: undefined;
						if (!matched) continue;
						const headSha = ag.workspace ? os.worktrees.headSha(ag.workspace) : undefined;
						const hasDiff = headSha
							? headSha !== os.worktrees.baseSha
							: Boolean(os.worktrees.diffRefs?.(os.worktrees.baseSha, ag.branch, { maxChars: 64 }).trim());
						if (!hasDiff) continue;
						seenBranches.add(ag.branch);
						const agFindings = findings.filter((f) => f.authorAgentId === ag.id);
						const bestScore = agFindings.reduce((max, f) => Math.max(max, f.score ?? f.confidence ?? 0), -Infinity);
						const accepted = agFindings.some((f) => f.status === "accepted") ? 1 : 0;
						peerCandidates.push({
							handle: ag.handle,
							branch: ag.branch,
							agentId: ag.id,
							driverId: ag.driverId,
							laneIdx: matched.laneIdx,
							bestScore,
							accepted,
						});
					}
				}

				const integration = os.integration ?? new IntegrationPipeline(os);
				const assembled = await integration.assembleBranches({
					branches: peerCandidates,
					goal,
					actorName: "substrate-trunk",
					cachePrefix: `${os.runId}:substrate`,
					totalExpectedBranches: handles.length,
					enableConflictResolution: true,
					enableSemanticRepair,
					consolidateAfterRepair: true,
					signal,
					closeoutSignal: closeoutSignal ?? os.closeoutSignal,
				});

				const accepted = os.store.list("findings", { runId: os.runId }).filter((f) => f.status === "accepted").length;
				const posts = os.store.list("posts", { runId: os.runId }).length;
				return {
					status: signal.aborted ? "stopped" : "done",
					summary: `Substrate peers (${peerCount} peers × ${rounds} rounds): ${posts} board posts, ${assembled.mergedCount} merged onto trunk (${assembled.resolvedConflicts}/${assembled.conflictCount} conflicts resolved), ${accepted} accepted findings.`,
				};
			} finally {
				await Promise.allSettled(handles.map((h) => h.close()));
			}
		},
	};
}
