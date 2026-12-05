import type { SwarmOsApi, TopologyOutcome, TopologyPlugin } from "@one-piece/core";
import { IntegrationPipeline } from "../integration.ts";

export interface HierarchyTopologyOptions {
	maxWorkers?: number;
	maxWorkerTurns?: number;
}

interface PlanSubtask {
	title: string;
	description: string;
}

function extractPlan(text: string, maxWorkers: number): PlanSubtask[] | undefined {
	const match = /\{[\s\S]*\}/.exec(text);
	if (match) {
		try {
			const parsed = JSON.parse(match[0]) as { subtasks?: Array<{ title?: unknown; description?: unknown }> };
			if (Array.isArray(parsed.subtasks) && parsed.subtasks.length) {
				return parsed.subtasks
					.filter((s) => typeof s?.title === "string" && typeof s?.description === "string")
					.slice(0, maxWorkers)
					.map((s) => ({ title: String(s.title), description: String(s.description) }));
			}
		} catch {
			// Fall back to single subtask.
		}
	}
	return undefined;
}

function parsePlan(text: string, fallbackGoal: string, maxWorkers: number): PlanSubtask[] {
	return extractPlan(text, maxWorkers) ?? [{ title: "Execute goal", description: fallbackGoal }];
}

/**
 * Native Hierarchical Topology:
 * 1. Lean Planner (`role: "planner"`, e.g. thin PiInProcess or stateless `codex exec --output-schema`)
 *    decomposes the goal into independent subtasks.
 * 2. Bounded non-recursive CLI leaf workers (`canSpawn: false`) execute each subtask in isolated git worktrees.
 * 3. Integrator (`role: "integrator"`) synthesizes & merges the verified branches onto a single deliverable.
 */
export function hierarchyTopology(opts: HierarchyTopologyOptions = {}): TopologyPlugin {
	const maxWorkers = opts.maxWorkers ?? 3;

	return {
		name: "hierarchy",
		description: "Recursive Planner decomposes goal -> parallel recursive subtask leads -> single-writer Integrator.",
		async run(os: SwarmOsApi, { goal, rubric, signal, closeoutSignal }): Promise<TopologyOutcome> {
			if ((await os.waitIfPaused?.(signal)) === "coalescing") {
				return { status: "stopped", summary: "Hierarchy coalesced before planning." };
			}
			const preExistingAgentIds = new Set(os.store.list("agents", { runId: os.runId }).map((a) => a.id));
			const baseDepth = os.depth ?? 0;
			const plannerSubtree = os.subtreeId ? `${os.subtreeId}/hierarchy-planner` : "hierarchy-planner";

			// Phase 1: Recursive Planning
			os.bus.emit(os.runId, "phase.changed", { to: "plan", reason: "Decomposing goal into subtasks" });
			const planner = await os.spawnWorker({
				role: "planner",
				subtreeId: plannerSubtree,
				depth: baseDepth,
				readOnly: false,
				canSpawn: true,
				requireOutputSchema: true,
				cacheKeyPrefix: `${os.runId}:hierarchy-planner`,
				toolScope: {
					board: "read-write",
					defaultChannel: "swarm",
					defaultPostVisibility: "global",
					subtreeId: plannerSubtree,
					artifacts: true,
					findings: false,
					tasks: false,
					nominate: false,
					scheduler: "auto",
					skills: false,
					canSpawn: true,
					spawnAgents: true,
					spawnTopology: true,
				},
				systemPrompt: [
					"You are a concise engineering lead. Decompose the goal into disjoint, testable subtasks and share cross-cutting insights on `#swarm` via Swarm Reddit (`board_post` with flair `kind`, `board_react`, `swarm_users`, `dm_send`/`dm_inbox`).",
					"You may also call `spawn_topology` or `spawn_agents` + `await_agents` for complex subproblems, or return a JSON subtask plan directly (each subtask lead can also recurse).",
					'Respond with JSON: {"subtasks":[{"title":"...","description":"..."}]}',
				].join("\n"),
			});

			let subtasks: PlanSubtask[];
			let plannerSummary = "";
			const plannerDescendantBranches: Array<{
				handle: string;
				branch: string;
				agentId: string;
				driverId: string;
				summary: string;
				findingId?: string;
				bestScore?: number;
				accepted: number;
			}> = [];
			try {
				const planRes = await planner.runTurn(
					`Goal: ${goal}\n${rubric ? `Rubric: ${rubric}\n` : ""}Produce up to ${maxWorkers} disjoint subtasks with clear file boundaries.`,
					{ signal },
				);
				plannerSummary = planRes.finalText.slice(0, 800);
				os.worktrees.commitWip(planner.workspace, "one-piece(hierarchy-planner)");
				const allFindings = os.store.list("findings", { runId: os.runId });
				const seenBranches = new Set<string>();
				for (const ag of os.store.list("agents", { runId: os.runId })) {
					if (preExistingAgentIds.has(ag.id) || !ag.branch || seenBranches.has(ag.branch)) continue;
					if (ag.role === "integrator" || ag.role === "reviewer" || ag.role === "explorer") continue;
					if (ag.subtreeId && ag.subtreeId !== plannerSubtree && !ag.subtreeId.startsWith(`${plannerSubtree}/`)) continue;
					const headSha = ag.workspace ? os.worktrees.headSha(ag.workspace) : undefined;
					const hasDiff = headSha
						? headSha !== os.worktrees.baseSha
						: Boolean(os.worktrees.diffRefs?.(os.worktrees.baseSha, ag.branch, { maxChars: 64 }).trim());
					if (!hasDiff) continue;
					seenBranches.add(ag.branch);
					const agFindings = allFindings.filter((f) => f.authorAgentId === ag.id);
					const bestScore = agFindings.reduce((m, f) => Math.max(m, f.score ?? f.confidence ?? 0), -Infinity);
					const accepted = agFindings.some((f) => f.status === "accepted") ? 1 : 0;
					plannerDescendantBranches.push({
						handle: ag.handle,
						branch: ag.branch,
						agentId: ag.id,
						driverId: ag.driverId,
						summary: ag.summary?.slice(0, 800) ?? "",
						findingId: agFindings[0]?.id,
						bestScore: Number.isFinite(bestScore) ? bestScore : undefined,
						accepted,
					});
				}
				const extracted = extractPlan(planRes.finalText, maxWorkers);
				if (extracted) {
					subtasks = extracted;
				} else if (plannerDescendantBranches.length > 0) {
					subtasks = [];
				} else {
					subtasks = parsePlan(planRes.finalText, goal, maxWorkers);
				}
			} finally {
				await planner.close();
			}

			const createdTasks = subtasks.map((st) =>
				os.createTask({ title: st.title, description: st.description, createdBy: "planner" }),
			);

			// Phase 2: Parallel Subtask Execution (recursive subtask leads when `recursive` is true; bounded leaf workers otherwise)
			if ((await os.waitIfPaused?.(signal)) === "coalescing") {
				return { status: "stopped", summary: "Hierarchy coalesced before worker execution." };
			}
			if (createdTasks.length > 0) {
				os.bus.emit(os.runId, "phase.changed", {
					from: "plan",
					to: "execute",
					reason: `Dispatching ${createdTasks.length} recursive subtask leads`,
				});
			}
			type DescendantBranch = {
				handle: string;
				branch: string;
				agentId: string;
				driverId: string;
				summary: string;
				findingId?: string;
				bestScore?: number;
				accepted: number;
			};
			const workerResults = await Promise.all(
				createdTasks.map(async (task, idx) => {
					if (os.isInCloseoutReserve() || signal.aborted) {
						return {
							task,
							branch: undefined as string | undefined,
							hasCommits: false,
							summary: "Skipped due to reserve/abort",
							findingId: undefined as string | undefined,
							descendants: [] as DescendantBranch[],
						};
					}
					const subtaskSubtree = os.subtreeId ? `${os.subtreeId}/subtask-${idx + 1}` : `subtask-${idx + 1}`;
					const worker = await os.spawnWorker({
						role: "planner",
						taskId: task.id,
						handle: `subtask-${idx + 1}`,
						subtreeId: subtaskSubtree,
						depth: baseDepth,
						canSpawn: true,
						preferInProcess: false,
						preferFastOrchestrator: false,
						maxTurns: opts.maxWorkerTurns,
						cacheKeyPrefix: `${os.runId}:hierarchy-worker`,
						toolScope: {
							board: "read-write",
							defaultChannel: "swarm",
							artifacts: true,
							findings: true,
							tasks: false,
							nominate: false,
							scheduler: "auto",
							subtreeId: subtaskSubtree,
							defaultPostVisibility: "global",
							canSpawn: true,
							spawnAgents: true,
							spawnTopology: true,
						},
						systemPrompt: [
							"You are a recursive subtask lead in an isolated git worktree.",
							"Stay strictly within your assigned subtask. Run tests, then call report_finding or summarize your work.",
							"For complex subtasks, you may recursively spawn child `planner`/`worker` agents via `spawn_agents` + `await_agents` or launch a recursive sub-topology via `spawn_topology` (all committed branches in your subtree are integrated in Phase 3).",
						].join("\n"),
					});
					const claim = os.store.claimTaskLease(os.runId, task.id, worker.agent.id, 300_000);
					try {
						const res = await worker.runTurn(
							`Subtask: ${task.title}\n\n${task.description}\n\nFor complex subtasks, you may implement directly or recursively delegate via \`spawn_agents\` / \`spawn_topology\` + \`await_agents\`.\n\nOverall goal context: ${goal}`,
							{ signal },
						);
						os.worktrees.commitWip(worker.workspace, `one-piece(${task.id}): ${task.title}`);
						const headSha = os.worktrees.headSha(worker.workspace);
						const hasCommits = Boolean(worker.branch && headSha && headSha !== os.worktrees.baseSha);
						const diff = os.worktrees.diffStat(worker.workspace);

						const subtaskDescendants: DescendantBranch[] = [];
						const allFindings = os.store.list("findings", { runId: os.runId });
						const seenSub = new Set<string>(worker.branch ? [worker.branch] : []);
						for (const ag of os.store.list("agents", { runId: os.runId })) {
							if (ag.id === worker.agent.id || preExistingAgentIds.has(ag.id) || !ag.branch || seenSub.has(ag.branch)) continue;
							if (ag.role === "integrator" || ag.role === "reviewer" || ag.role === "explorer") continue;
							if (ag.subtreeId !== subtaskSubtree && !ag.subtreeId?.startsWith(`${subtaskSubtree}/`)) continue;
							const agHead = ag.workspace ? os.worktrees.headSha(ag.workspace) : undefined;
							const hasDiff = agHead
								? agHead !== os.worktrees.baseSha
								: Boolean(os.worktrees.diffRefs?.(os.worktrees.baseSha, ag.branch, { maxChars: 64 }).trim());
							if (!hasDiff) continue;
							seenSub.add(ag.branch);
							const agFindings = allFindings.filter((f) => f.authorAgentId === ag.id);
							const bestScore = agFindings.reduce((m, f) => Math.max(m, f.score ?? f.confidence ?? 0), -Infinity);
							const accepted = agFindings.some((f) => f.status === "accepted") ? 1 : 0;
							subtaskDescendants.push({
								handle: ag.handle,
								branch: ag.branch,
								agentId: ag.id,
								driverId: ag.driverId,
								summary: ag.summary?.slice(0, 800) ?? "",
								findingId: agFindings[0]?.id,
								bestScore: Number.isFinite(bestScore) ? bestScore : undefined,
								accepted,
							});
						}

						let findingId = os.store.list("findings", { runId: os.runId }).find((f) => f.authorAgentId === worker.agent.id)?.id;
						if (!findingId && res.status === "completed" && (hasCommits || subtaskDescendants.length === 0)) {
							const f = await os.trust.submitFinding(
								{
									agentId: worker.agent.id,
									driverId: worker.agent.driverId,
									taskId: task.id,
									workspace: worker.workspace,
									claim: `${task.title}`,
									summary: `${res.finalText.slice(0, 1200)}\nDiff:\n${diff}`,
									level: "empirical",
								},
								signal,
							);
							findingId = f.id;
						}
						if (claim.claimed && claim.task) {
							os.store.releaseTaskLease(task.id, worker.agent.id, claim.task.fencingToken, res.status === "completed" ? "done" : "blocked", {
								result: res.finalText.slice(0, 800),
								findingId,
							});
							os.bus.emit(os.runId, "task.status", { taskId: task.id, status: res.status === "completed" ? "done" : "blocked", result: res.finalText.slice(0, 400) }, worker.agent.id);
						}
						return {
							task,
							branch: hasCommits ? worker.branch : undefined,
							hasCommits,
							summary: res.finalText.slice(0, 800),
							findingId,
							descendants: subtaskDescendants,
						};
					} finally {
						await worker.close();
					}
				}),
			);

			// Phase 3: Single-Writer Integration (when multiple subtasks/branches ran, or planner/subtask leads delegated via recursive children)
			if ((await os.waitIfPaused?.(signal)) === "coalescing") {
				return { status: "stopped", summary: "Hierarchy coalesced before integration." };
			}
			const allDescendantBranches: DescendantBranch[] = [];
			const seenDescendantBranches = new Set<string>();
			for (const b of [...plannerDescendantBranches, ...workerResults.flatMap((r) => r.descendants)]) {
				if (seenDescendantBranches.has(b.branch)) continue;
				seenDescendantBranches.add(b.branch);
				allDescendantBranches.push(b);
			}
			const committedWorkerResults = workerResults.filter((r) => r.hasCommits && r.branch);
			if (committedWorkerResults.length === 0 && allDescendantBranches.length > 0 && !signal.aborted) {
				os.bus.emit(os.runId, "phase.changed", { from: workerResults.length ? "execute" : "plan", to: "integrate", reason: `Assembling ${allDescendantBranches.length} recursive descendant branch(es)` });
				const integration = os.integration ?? new IntegrationPipeline(os);
				const assembled = await integration.assembleBranches({
					branches: allDescendantBranches.map((b) => ({
						handle: b.handle,
						branch: b.branch,
						agentId: b.agentId,
						driverId: b.driverId,
						bestScore: b.bestScore,
						accepted: b.accepted,
						summary: b.summary,
					})),
					goal,
					actorName: "hierarchy-trunk",
					cachePrefix: `${os.runId}:hierarchy`,
					totalExpectedBranches: allDescendantBranches.length,
					enableConflictResolution: true,
					enableSemanticRepair: true,
					signal,
					closeoutSignal: closeoutSignal ?? os.closeoutSignal,
				});
				if (assembled.trunkFinding && assembled.trunkAccepted) {
					const rev = assembled.trunkFinding.submissions.at(-1)?.revision ?? 1;
					os.nominate(assembled.trunkFinding.id, rev, false);
					return {
						status: signal.aborted ? "stopped" : "done",
						summary: `Hierarchy assembled ${assembled.mergedCount}/${allDescendantBranches.length} recursive branches. ${plannerSummary}`.trim(),
						nominatedFindingId: assembled.trunkFinding.id,
						nominatedRevision: rev,
					};
				}
				return {
					status: signal.aborted ? "stopped" : "done",
					summary: plannerSummary || `Hierarchy assembled ${assembled.mergedCount}/${allDescendantBranches.length} recursive branches.`,
				};
			}
			if (committedWorkerResults.length + allDescendantBranches.length > 1 && !signal.aborted) {
				os.bus.emit(os.runId, "phase.changed", { from: "execute", to: "integrate", reason: "Synthesizing verified branches" });
				const integrator = await os.spawnWorker({
					role: "integrator",
					canSpawn: false,
					cacheKeyPrefix: `${os.runId}:hierarchy-integrator`,
					toolScope: {
						board: "read-write",
						artifacts: true,
						findings: true,
						tasks: false,
						nominate: true,
						scheduler: "auto",
						codeMode: true,
					},
					systemPrompt: [
						"You are the single-writer Integrator. Combine the completed subtask branches cleanly, resolve any conflicts,",
						"run end-to-end checks, and call report_finding + nominate with the final integrated solution.",
					].join("\n"),
				});
				try {
					const branchReport = [
						...allDescendantBranches.map(
							(b) => `- Recursive child ${b.handle}: branch=${b.branch}, finding=${b.findingId ?? "none"}\n  Summary: ${b.summary}`,
						),
						...committedWorkerResults.map(
							(r) => `- Task ${r.task.id} (${r.task.title}): branch=${r.branch ?? "none"}, finding=${r.findingId ?? "none"}\n  Summary: ${r.summary}`,
						),
					].join("\n");
					const res = await integrator.runTurn(
						`Goal: ${goal}\n\nCompleted subtask & recursive branches:\n${branchReport}\n\nMerge or integrate these changes cleanly in your worktree, run full tests, and call report_finding + nominate.`,
						{ signal },
					);
					os.worktrees.commitWip(integrator.workspace, "one-piece: integrated deliverable");
					const existingInt = os.store.list("findings", { runId: os.runId }).find((f) => f.authorAgentId === integrator.agent.id);
					if (!existingInt && res.status === "completed") {
						const f = await os.trust.submitFinding(
							{
								agentId: integrator.agent.id,
								driverId: integrator.agent.driverId,
								workspace: integrator.workspace,
								claim: `Integrated solution for: ${goal.slice(0, 120)}`,
								summary: res.finalText.slice(0, 1500),
								level: "empirical",
								buildsOn: [
									...allDescendantBranches.map((b) => b.findingId),
									...committedWorkerResults.map((r) => r.findingId),
								].filter((id): id is string => Boolean(id)),
							},
							signal,
						);
						if (f.status === "accepted") os.nominate(f.id);
					}
					return { status: "done", summary: res.finalText.slice(0, 1000) || "Hierarchy integration completed." };
				} finally {
					await integrator.close();
				}
			}

			return {
				status: signal.aborted ? "stopped" : "done",
				summary: workerResults.map((r) => `${r.task.title}: ${r.summary.slice(0, 200)}`).join("\n"),
			};
		},
	};
}
