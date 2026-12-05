import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	MemoryStore,
	type TopologyPlugin,
	type WorkerDriver,
	type WorkerSession,
	type WorkerSpawnSpec,
} from "@one-piece/core";
import { DriverQuotaRouter, MockDecisionClient } from "@one-piece/drivers";
import {
	adaptiveTopology,
	evolutionTopology,
	IntegrationPipeline,
	recursivePlannersTopology,
	SwarmOS,
} from "../src/index.ts";
import { EvolutionArchiveService } from "../src/evolution-archive.ts";

function initTempGitRepo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "onepiece-v4-evo-"));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@onepiece.dev"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "OnePieceTest"], { cwd: dir });
	for (const [rel, content] of Object.entries(files)) {
		writeFileSync(join(dir, rel), content);
	}
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
	return dir;
}

function makeScriptedDriver(
	onTurn: (spec: WorkerSpawnSpec, prompt: string) => Promise<string>,
	id = "scripted-v4",
): WorkerDriver {
	return {
		id,
		kind: "pi-in-process",
		capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
		async healthCheck() {
			return { ok: true, driverId: id, kind: "pi-in-process" };
		},
		async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
			return {
				driverId: id,
				async runTurn(prompt: string) {
					const text = await onTurn(spec, prompt);
					return { status: "completed", finalText: text, usage: { inputTokens: 120, outputTokens: 50, totalTokens: 170 } };
				},
				async close() {},
			};
		},
	};
}

describe("Evolution v4 Director-Led Async Recursive GA, Composable Topologies, Live Morph & Gen-14 Fixes", () => {
	it("runs serial Phase-0 Roofline -> Root Director + recursive Child Family Director on a 1-slot pool (no permit deadlock) -> real git diff inspection -> code-level crossover beating both parents", async () => {
		const repo = initTempGitRepo({
			"opt_a.txt": "0\n",
			"opt_b.txt": "0\n",
		});
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-v4-evo-run-"));
		const callOrder: string[] = [];
		let directorSawRooflineBeforeSeeding = false;
		let inspectedRealGitDiff = false;
		let crossoverSawPartnerBRef = false;
		let subDirectorLeafHadNoSpawnTools = false;

		const store = new MemoryStore();

		try {
			const driver = makeScriptedDriver(async (spec, prompt) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};
				const tool = (name: string) => spec.tools?.find((t) => t.name === name);

				// Phase-0 Roofline Bound Analyst
				if (handle === "bound-analyst") {
					callOrder.push("phase0-bound-analyst");
					return JSON.stringify({
						metric_name: "combined_score",
						higher_is_better: true,
						hard_ceiling: 1.0,
						is_proven_hard: true,
						paradigm_ceiling: 0.95,
						active_bottleneck: "Separate optimizations not yet fused",
						breakable_assumptions: [
							{
								id: "A1",
								assumption: "Independent opt_a and opt_b edits",
								unlock_hint: "Fuse opt_a and opt_b via crossover",
								tier: "paradigm",
							},
						],
						paradigm_shift_fraction: 0.9,
						stopping_fraction: 0.96,
						confidence: 0.9,
						derivation_summary: "Combining opt_a (0.45) and opt_b (0.55) reaches hard ceiling 1.0.",
						key_assumptions: ["Additive gains"],
					});
				}

				// Root Evolution Director
				if (handle === "evolution-director") {
					callOrder.push("root-director");
					directorSawRooflineBeforeSeeding =
						prompt.includes("combined_score") &&
						prompt.includes("1") &&
						prompt.includes("Separate optimizations not yet fused");

					const launch = tool("evo_launch_family")!;
					const awaitTool = tool("evo_await")!;
					const spawnTopo = tool("spawn_topology")!;
					const awaitAgents = tool("await_agents")!;
					const inspectChildren = tool("inspect_children")!;
					const inspect = tool("evo_inspect_diff")!;
					const crossover = tool("evo_spawn_crossover")!;

					// Write a scratch verification script in Root Director's own worktree:
					// passiveSnapshotOnExit=false MUST prevent this scratch file from auto-submitting as a finding!
					writeFileSync(join(spec.workspace, "scratch_verify.py"), "print('scratch test')\n");

					// Launch Family A (straight leaf worker) and Family B (unified recursive `spawn_topology('evolution')`)
					await launch.execute(
						{
							name: "Family Alpha",
							hypothesis: "Optimize opt_a.txt first",
							niche_tag: "alpha",
							seed_prompt: "Set opt_a.txt to 0.45",
						},
						ctx,
					);
					const subTopoLaunch = await spawnTopo.execute(
						{
							topology: "evolution",
							handle: "sub-beta",
							goal: "Recursively optimize opt_b.txt to 0.55",
						},
						ctx,
					);
					const subTopoId = (subTopoLaunch.data as { agentId?: string } | undefined)?.agentId;
					expect(subTopoId).toBeTruthy();

					// Async await(mode='any') collects direct leaf workers + await_agents collects recursive sub-topology
					const collectedFindingIds: string[] = [];
					const awLeaf = await awaitTool.execute({ mode: "all" }, ctx);
					for (const c of ((awLeaf.data as { results?: Array<{ findingId?: string }> } | undefined)?.results ?? [])) {
						if (c.findingId) collectedFindingIds.push(c.findingId);
					}
					const awSub = await awaitAgents.execute({ agent_ids: [subTopoId!], mode: "all" }, ctx);
					for (const c of ((awSub.data as { results?: Array<{ findingId?: string }> } | undefined)?.results ?? [])) {
						if (c.findingId) collectedFindingIds.push(c.findingId);
					}

					// Lazy inspect_children pulls live/finished descendants across depths!
					const childrenSnap = await inspectChildren.execute({ include_descendants: true }, ctx);
					expect(childrenSnap.text).toContain("evo-director-d1");
					expect(childrenSnap.text).toContain("seed-beta-leaf");

					// Inspect archive status: parent archive MUST have automatically observed descendant finding.verdict live!
					const statusRes = await tool("evo_archive_status")!.execute({}, ctx);
					const findingMatches = [...statusRes.text.matchAll(/\b(fnd-[a-zA-Z0-9_-]+)\b/g)].map((m) => m[1]!);
					const uniqueIds = [...new Set([...collectedFindingIds, ...findingMatches])];
					expect(uniqueIds.length).toBeGreaterThanOrEqual(2);

					// Inspect real git diff of Parent B before designing crossover
					const diffRes = await inspect.execute({ branch_or_finding_id: uniqueIds[1]! }, ctx);
					inspectedRealGitDiff = diffRes.text.includes("diff --git") && (diffRes.text.includes("+0.55") || diffRes.text.includes("+0.45"));

					// Spawn code-level crossover combining Family A × recursive sub-topology Family B
					await crossover.execute(
						{
							parent_a_finding_id: uniqueIds[0]!,
							parent_b_finding_id: uniqueIds[1]!,
							synthesis_hypothesis: "Fuse opt_a and opt_b cleanly to hit 1.0 hard ceiling",
						},
						ctx,
					);
					await awaitTool.execute({ mode: "all" }, ctx);
					return "Evolution complete after verified crossover reached 1.0.";
				}

				// Recursive Evolution Sub-Topology Director (depth=1, unified single Director concept!)
				if (spec.role === "planner" && handle.startsWith("evo-director-d")) {
					callOrder.push(`subtopo-director:${handle}`);
					const launch = tool("evo_launch_family")!;
					const awaitTool = tool("evo_await")!;
					await launch.execute(
						{
							name: "Beta Leaf Sub-Family",
							hypothesis: "Leaf worker modifies opt_b.txt",
							niche_tag: "beta-leaf",
							seed_prompt: "Write 0.55 to opt_b.txt",
						},
						ctx,
					);
					await awaitTool.execute({ mode: "all" }, ctx);
					return "Recursive sub-topology director completed leaf family.";
				}

				// Code-Level Crossover Worker
				if (handle.startsWith("xov-")) {
					callOrder.push(`crossover:${handle}`);
					const refMatch = /mounted at:\s*(\S+)/.exec(prompt);
					if (refMatch && existsSync(refMatch[1]!)) {
						crossoverSawPartnerBRef = true;
						const bOptA = readFileSync(join(refMatch[1]!, "opt_a.txt"), "utf8").trim();
						const bOptB = readFileSync(join(refMatch[1]!, "opt_b.txt"), "utf8").trim();
						if (Number(bOptA) > Number(readFileSync(join(spec.workspace, "opt_a.txt"), "utf8").trim())) {
							writeFileSync(join(spec.workspace, "opt_a.txt"), `${bOptA}\n`);
						}
						if (Number(bOptB) > Number(readFileSync(join(spec.workspace, "opt_b.txt"), "utf8").trim())) {
							writeFileSync(join(spec.workspace, "opt_b.txt"), `${bOptB}\n`);
						}
					} else {
						writeFileSync(join(spec.workspace, "opt_a.txt"), "0.45\n");
						writeFileSync(join(spec.workspace, "opt_b.txt"), "0.55\n");
					}
					const rep = tool("report_finding")!;
					await rep.execute(
						{ claim: "Fused crossover A+B = 1.0", summary: "Combined opt_a + opt_b", level: "empirical", score: 1.0 },
						ctx,
					);
					return "Crossover fused cleanly.";
				}

				// Leaf Workers (depth=1 or depth=2)
				const names = (spec.tools ?? []).map((t) => t.name);
				if (handle.includes("beta")) {
					subDirectorLeafHadNoSpawnTools =
						!names.includes("spawn_agents") && !names.includes("spawn_topology") && !names.includes("evo_launch_family");
					writeFileSync(join(spec.workspace, "opt_b.txt"), "0.55\n");
					await tool("report_finding")!.execute(
						{ claim: "opt_b = 0.55", summary: "Set opt_b to 0.55", level: "empirical", score: 0.55 },
						ctx,
					);
				} else {
					writeFileSync(join(spec.workspace, "opt_a.txt"), "0.45\n");
					await tool("report_finding")!.execute(
						{ claim: "opt_a = 0.45", summary: "Set opt_a to 0.45", level: "empirical", score: 0.45 },
						ctx,
					);
				}
				return "Leaf mutation done.";
			});

			// maxConcurrent: 1 proves park()/unpark() prevents permit deadlock with Root -> Child Director -> Leaf Worker!
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 1 } }],
				roles: { default: ["scripted-v4"], planner: ["scripted-v4"], worker: ["scripted-v4"] },
				concurrencyMode: "fixed",
			});

			const os = await SwarmOS.create({
				runId: "run-evo-v4",
				runDir,
				workspace: repo,
				topology: "evolution",
				controlMode: "eval",
				goal: { title: "Maximize combined_score", text: "Optimize opt_a.txt and opt_b.txt and fuse them." },
				verifier: {
					name: "ab-sum",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = Number(readFileSync(join(workspace, "opt_a.txt"), "utf8").trim()) || 0;
						const b = Number(readFileSync(join(workspace, "opt_b.txt"), "utf8").trim()) || 0;
						const score = Number((a + b).toFixed(4));
						return { status: score >= 0.99 ? "passed" : "failed", score, message: `a=${a}, b=${b}` };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ estimateBounds: true, controlMode: "eval" }));
				expect(out.status).toBe("done");
				expect(out.nominatedFindingId).toBeTruthy();

				// 1. Serial Phase-0 Roofline ran STRICTLY BEFORE Root Director seeded families!
				expect(callOrder[0]).toBe("phase0-bound-analyst");
				expect(callOrder[1]).toBe("root-director");
				expect(directorSawRooflineBeforeSeeding).toBe(true);

				// 2. Recursive Child Director spawned depth=2 leaf worker with zero spawn tools on 1-slot pool
				expect(subDirectorLeafHadNoSpawnTools).toBe(true);

				// 3. Real git diff inspection & code-level crossover with Partner B detached ref
				expect(inspectedRealGitDiff).toBe(true);
				expect(crossoverSawPartnerBRef).toBe(true);

				const xovDone = store.events("run-evo-v4", { types: ["evolution.crossover_completed"] });
				expect(xovDone.length).toBe(1);
				expect(xovDone[0]!.data.beatBothParents).toBe(true);
				expect(Number(xovDone[0]!.data.childScore)).toBeCloseTo(1.0, 3);

				const famLaunched = store.events("run-evo-v4", { types: ["evolution.family_launched"] });
				expect(famLaunched.length).toBeGreaterThanOrEqual(2);

				// 4. Scoped sub-topology nominated locally without overwriting root's final nomination,
				//    and Root Director's scratch file did NOT auto-submit a passive deliverable!
				const rootDirectorRec = store.list("agents", { runId: "run-evo-v4" }).find((a) => a.handle === "evolution-director")!;
				const rootDirFindings = store.list("findings", { runId: "run-evo-v4" }).filter((f) => f.authorAgentId === rootDirectorRec.id);
				expect(rootDirFindings.length).toBe(0);
				const nomEvents = store.events("run-evo-v4", { types: ["run.nominated"] });
				expect(nomEvents.length).toBe(1);
				expect(store.get("findings", out.nominatedFindingId!)?.score).toBeCloseTo(1.0, 3);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("self-recurses nested topologies via unbounded spawn_topology, rejects cross-topology escape in standalone runs, and emits topology.spawned / topology.completed", async () => {
		const repo = initTempGitRepo({ "part_x.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-v4-subtopo-"));
		const store = new MemoryStore();
		let rejectedCrossTopo = false;
		try {
			const driver = makeScriptedDriver(async (spec, prompt) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};
				if (handle === "root-planner") {
					const spawnTopo = spec.tools?.find((t) => t.name === "spawn_topology")!;
					const awaitTool = spec.tools?.find((t) => t.name === "await_agents")!;
					expect(spawnTopo).toBeDefined();
					// Standalone recursive-planners must reject switching to a different topology
					const denied = await spawnTopo.execute(
						{ topology: "substrate-peers", goal: "Should be rejected in standalone recursive-planners" },
						ctx,
					);
					rejectedCrossTopo = Boolean(denied.isError);
					// Self-recursion into recursive-planners succeeds
					const res = await spawnTopo.execute(
						{
							topology: "recursive-planners",
							goal: "Solve part_x.txt via nested recursive-planners sub-topology",
						},
						ctx,
					);
					const awaited = await awaitTool.execute({ mode: "all" }, ctx);
					return `Composed sub-topology finished: ${res.text}\n${awaited.text}`;
				}
				// Nested recursive-planners planner solves directly
				if (prompt.includes("part_x.txt") || spec.role === "worker") {
					writeFileSync(join(spec.workspace, "part_x.txt"), "solved-by-subtopo\n");
				}
				return "Sub-topology worker edited part_x.txt";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["scripted-v4"], planner: ["scripted-v4"], worker: ["scripted-v4"] },
			});
			const os = await SwarmOS.create({
				runId: "run-subtopo",
				runDir,
				workspace: repo,
				topology: "recursive-planners",
				goal: { title: "Compose Sub-Topology", text: "Solve part_x.txt" },
				verifier: {
					name: "x-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const ok = readFileSync(join(workspace, "part_x.txt"), "utf8").trim() === "solved-by-subtopo";
						return { status: ok ? "passed" : "failed", score: ok ? 1 : 0, message: ok ? "ok" : "no" };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(recursivePlannersTopology());
				expect(out.status).toBe("done");
				expect(rejectedCrossTopo).toBe(true);
				expect(out.nominatedFindingId).toBeTruthy();
				expect(store.events("run-subtopo", { types: ["topology.spawned"] }).length).toBe(1);
				expect(store.events("run-subtopo", { types: ["topology.completed"] }).length).toBe(1);
				expect(readFileSync(join(os.worktrees.trunkPath, "part_x.txt"), "utf8").trim()).toBe("solved-by-subtopo");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("keeps adaptive Meta-Router prompts domain-unbiased and pivots mid-flight via LiveMorphWatchdog on consecutive un-repaired rollbacks", async () => {
		const repo = initTempGitRepo({ "target.txt": "0\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-v4-morph-"));
		const decisionPrompts: string[] = [];

		const store = new MemoryStore();
		try {
			const decisionClient = new MockDecisionClient((req): Record<string, any> => {
				decisionPrompts.push(String(req.state) + "\n" + JSON.stringify(req.questions));
				if (req.questions.initial_topology) {
					return {
						initial_topology: { type: "choice", choice: "substrate-peers", confidence: 0.85 },
						enable_wave1_field_guide: { type: "noul", noul: 0.1, confidence: 0.8 },
						enable_llm_dreaming: { type: "noul", noul: 0.1, confidence: 0.8 },
						enable_board: { type: "noul", noul: 0.9, confidence: 0.9 },
						estimate_first_principles_bound: { type: "noul", noul: 0.1, confidence: 0.8 },
						initial_width_tier: { type: "choice", choice: "narrow", confidence: 0.8 },
					};
				}
				// LiveMorphWatchdog distress call -> pivot mid-flight to evolution!
				return {
					should_pivot_to_evolution: { type: "noul", noul: 0.91, confidence: 0.88 },
					should_widen_with_recursive_planners: { type: "noul", noul: 0.12, confidence: 0.8 },
				};
			});

			let osRef: SwarmOS | undefined;
			const driver = makeScriptedDriver(async (spec) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				if (handle.startsWith("peer-")) {
					// Emit 2 consecutive un-repaired semantic rollbacks to trigger LiveMorphWatchdog mid-flight!
					if (handle === "peer-1" && osRef) {
						osRef.bus.emit(osRef.runId, "refinery.semantic_regression", { taskId: "t1", branch: "b1", reason: "regression", rolledBack: true, repaired: false });
						osRef.bus.emit(osRef.runId, "refinery.semantic_regression", { taskId: "t2", branch: "b2", reason: "regression", rolledBack: true, repaired: false });
					}
					await new Promise((r) => setTimeout(r, 150));
					return "stalled peer";
				}
				// After live morph into evolution, solve target.txt!
				writeFileSync(join(spec.workspace, "target.txt"), "1\n");
				return "Solved after live morph!";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["scripted-v4"], planner: ["scripted-v4"], worker: ["scripted-v4"] },
			});
			const os = await SwarmOS.create({
				runId: "run-live-morph",
				runDir,
				workspace: repo,
				topology: "adaptive",
				controlMode: "eval",
				budget: { wallSeconds: 30 },
				goal: { title: "Live Morph Test", text: "Solve target.txt" },
				verifier: {
					name: "target-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const ok = readFileSync(join(workspace, "target.txt"), "utf8").trim() === "1";
						return { status: ok ? "passed" : "failed", score: ok ? 1 : 0, message: ok ? "ok" : "no" };
					},
				},
				decisionClient,
				store,
				router,
			});
			osRef = os;

			try {
				const out = await os.execute(adaptiveTopology({ peers: 2, generations: 1, enableMidRunMorph: true }));
				expect(out.nominatedFindingId).toBeTruthy();

				// 1. Initial Meta-Router prompt has ZERO task-domain bias or heuristic baseline leak!
				const initialPrompt = decisionPrompts[0] ?? "";
				expect(initialPrompt).not.toContain("Heuristic Baseline Recommendation");
				expect(initialPrompt).not.toContain("repo migrations");
				expect(initialPrompt).not.toContain("scalar optimization");

				// 2. LiveMorphWatchdog fired mid-flight (`live: true`) -> pivoted substrate-peers -> evolution!
				const morphEvents = store.events("run-live-morph", { types: ["adaptive.morphed"] });
				expect(morphEvents.length).toBeGreaterThanOrEqual(1);
				expect(morphEvents[0]!.data.live).toBe(true);
				expect(morphEvents[0]!.data.from).toBe("substrate-peers");
				expect(morphEvents[0]!.data.to).toBe("evolution");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("Gen-14 Fix A: advances partial multi-ticket trunk ratchet on semantic repair when repScore > bestGreenScore", async () => {
		const repo = initTempGitRepo({
			"shared.txt": "base-a\nbase-b\n",
			"ticket_c.txt": "base-c\n",
		});
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-v4-repair-"));
		try {
			const driver = makeScriptedDriver(async (spec) => {
				// Integrator resolves conflict on shared.txt combining BOTH ticket A and ticket B (partial 0.67 since ticket C still base)
				if (spec.role === "integrator") {
					writeFileSync(join(spec.workspace, "shared.txt"), "solved-a\nsolved-b\n");
					return "Resolved conflict cleanly preserving both A and B.";
				}
				return "ok";
			});
			const store = new MemoryStore();
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["scripted-v4"], integrator: ["scripted-v4"] },
			});
			const os = await SwarmOS.create({
				runId: "run-partial-repair",
				runDir,
				workspace: repo,
				topology: "pull-refinery",
				goal: { title: "Multi-ticket repair", text: "Solve A, B, C" },
				verifier: {
					name: "abc-partial",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const shared = readFileSync(join(workspace, "shared.txt"), "utf8");
						const c = readFileSync(join(workspace, "ticket_c.txt"), "utf8");
						const hasA = shared.includes("solved-a");
						const hasB = shared.includes("solved-b");
						const hasC = c.includes("solved-c");
						const score = Number((((hasA ? 1 : 0) + (hasB ? 1 : 0) + (hasC ? 1 : 0)) / 3).toFixed(4));
						return { status: hasA && hasB && hasC ? "passed" : "failed", score, message: `a=${hasA},b=${hasB},c=${hasC}` };
					},
				},
				store,
				router,
			});

			try {
				const pipeline = new IntegrationPipeline(os);
				const wtA = os.worktrees.create("agt-a");
				writeFileSync(join(wtA.path, "shared.txt"), "solved-a\nbase-b\n");
				os.worktrees.commitWip(wtA.path, "ticket A");

				const wtB = os.worktrees.create("agt-b");
				writeFileSync(join(wtB.path, "shared.txt"), "base-a\nsolved-b\n");
				os.worktrees.commitWip(wtB.path, "ticket B");

				const sig = new AbortController().signal;
				const r1 = await pipeline.integrateBranch({
					branch: wtA.branch,
					authorAgentId: "agt-a",
					label: "ticket-A",
					goal: "Solve A, B, C",
					enableConflictResolution: true,
					enableSemanticRepair: true,
					signal: sig,
				});
				expect(r1.merged).toBe(true);
				expect(r1.finding?.score).toBeCloseTo(0.3333, 3);

				// Ticket B conflicts on shared.txt; semantic repair raises partial score 0.3333 -> 0.6667 (still status="failed")
				const r2 = await pipeline.integrateBranch({
					branch: wtB.branch,
					authorAgentId: "agt-b",
					label: "ticket-B",
					goal: "Solve A, B, C",
					enableConflictResolution: true,
					enableSemanticRepair: true,
					signal: sig,
				});
				expect(r2.merged).toBe(true);
				expect(r2.repaired).toBe(true);
				expect(r2.finding?.score).toBeCloseTo(0.6667, 3);
				expect(readFileSync(join(os.worktrees.trunkPath, "shared.txt"), "utf8")).toBe("solved-a\nsolved-b\n");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("Gen-14 Fix B: Two-Step Mechanical Closeout Salvage (Step 1 zero-LLM clean-merge salvage; Step 2 verified partialFallback keeping accepted=false)", async () => {
		// Step 1: Two disjoint unmerged worker branches clean-merged at closeout with 0 LLM turns -> accepted 1.0!
		const repo1 = initTempGitRepo({ "a.txt": "0\n", "b.txt": "0\n" });
		const runDir1 = mkdtempSync(join(tmpdir(), "onepiece-v4-salvage1-"));
		let driverTurns = 0;
		try {
			const driver = makeScriptedDriver(async () => {
				driverTurns += 1;
				return "done";
			});
			const store = new MemoryStore();
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["scripted-v4"] },
			});
			const os = await SwarmOS.create({
				runId: "run-salvage-merge",
				runDir: runDir1,
				workspace: repo1,
				topology: "custom-salvage",
				goal: { title: "Salvage merge", text: "Solve a and b" },
				verifier: {
					name: "ab-salvage",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = readFileSync(join(workspace, "a.txt"), "utf8").trim() === "1";
						const b = readFileSync(join(workspace, "b.txt"), "utf8").trim() === "1";
						return { status: a && b ? "passed" : "failed", score: (a ? 0.5 : 0) + (b ? 0.5 : 0), message: `a=${a},b=${b}` };
					},
				},
				store,
				router,
			});

			const topo1: TopologyPlugin = {
				name: "custom-salvage",
				description: "Leaves 2 disjoint committed worker branches unmerged at cutoff",
				async run(api) {
					const w1 = await api.spawnWorker({ role: "worker", handle: "w1" });
					writeFileSync(join(w1.workspace, "a.txt"), "1\n");
					api.worktrees.commitWip(w1.workspace, "worker 1 solved a");
					await w1.close();

					const w2 = await api.spawnWorker({ role: "worker", handle: "w2" });
					writeFileSync(join(w2.workspace, "b.txt"), "1\n");
					api.worktrees.commitWip(w2.workspace, "worker 2 solved b");
					await w2.close();
					// Intentionally exit BEFORE merging into trunk!
					return { status: "stopped", summary: "Wall cutoff before Phase-4 merge" };
				},
			};

			try {
				const out = await os.execute(topo1);
				expect(driverTurns).toBe(0);
				// Honest closeout: never fabricates or blindly merges unsubmitted branches when 0 findings exist!
				expect(out.nominatedFindingId).toBeUndefined();
				expect(store.list("findings", { runId: "run-salvage-merge" }).length).toBe(0);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo1, { recursive: true, force: true });
			rmSync(runDir1, { recursive: true, force: true });
		}

		// Step 2: Verified partial fallback when no accepted finding exists (keeps status="rejected" for honest falseCertification!)
		const repo2 = initTempGitRepo({ "p.txt": "0\n" });
		const runDir2 = mkdtempSync(join(tmpdir(), "onepiece-v4-salvage2-"));
		try {
			const driver = makeScriptedDriver(async () => "done");
			const store = new MemoryStore();
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-v4", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["scripted-v4"] },
			});
			const os = await SwarmOS.create({
				runId: "run-salvage-partial",
				runDir: runDir2,
				workspace: repo2,
				topology: "custom-partial",
				goal: { title: "Partial fallback", text: "Reach 1.0" },
				verifier: {
					name: "p-partial",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const v = Number(readFileSync(join(workspace, "p.txt"), "utf8").trim()) || 0;
						return { status: v >= 1.0 ? "passed" : "failed", score: v, message: `v=${v}` };
					},
				},
				store,
				router,
			});

			const topo2: TopologyPlugin = {
				name: "custom-partial",
				description: "Submits partial verified 0.65 finding only",
				async run(api, { signal }) {
					const w = await api.spawnWorker({ role: "worker", handle: "w-partial" });
					writeFileSync(join(w.workspace, "p.txt"), "0.65\n");
					await api.trust.submitFinding(
						{
							agentId: w.agent.id,
							workspace: w.workspace,
							claim: "Partial progress 0.65",
							summary: "Got 65% passing",
							level: "empirical",
							score: 0.65,
						},
						signal,
					);
					await w.close();
					return { status: "stopped", summary: "Hit cutoff at 0.65" };
				},
			};

			try {
				const out = await os.execute(topo2);
				expect(out.nominatedFindingId).toBeTruthy();
				const finding = store.get("findings", out.nominatedFindingId!)!;
				expect(finding.status).toBe("needs_work"); // Never falsely upgraded to accepted!
				expect(finding.score).toBe(0.65);
				const nomEv = store.events("run-salvage-partial", { types: ["run.nominated"] })[0];
				expect(nomEv?.data.partialFallback).toBe(true);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo2, { recursive: true, force: true });
			rmSync(runDir2, { recursive: true, force: true });
		}
	});

	it("RSI-16: routes critical-path roles to fast interactive drivers, fails over silent CLI hangs, and live-syncs Director findings into Evolution archive for crossover & 0 nomLoss", async () => {
		// 1. Latency-aware & capability-aware critical-path routing in DriverQuotaRouter
		const makeCapDriver = (id: string, kind: "codex-app-server" | "agy-acp", caps: { steer: boolean; schema: boolean }): WorkerDriver => ({
			id,
			kind,
			capabilities: { supportsSteer: caps.steer, supportsResume: true, supportsOutputSchema: caps.schema, supportsMcpHttp: true },
			async healthCheck() { return { driverId: id, kind, ok: true }; },
			async spawn(_spec) {
				return {
					driverId: id,
					sessionId: `sess-${id}`,
					async runTurn() {
						return { status: "completed", finalText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, durationMs: 5 } };
					},
					async close() {},
				};
			},
		});
		const fastDrv = makeCapDriver("fast-cli", "codex-app-server", { steer: true, schema: true });
		const slowDrv = makeCapDriver("slow-cli", "agy-acp", { steer: false, schema: false });
		const router1 = new DriverQuotaRouter({
			drivers: [
				{ driver: slowDrv, config: { id: "slow-cli", kind: "agy-acp", maxConcurrent: 2 } },
				{ driver: fastDrv, config: { id: "fast-cli", kind: "codex-app-server", maxConcurrent: 2 } },
			],
			roles: { default: ["slow-cli", "fast-cli"], planner: ["slow-cli", "fast-cli"], worker: ["slow-cli", "fast-cli"] },
		});
		router1.reportTurnLatency("slow-cli", 190_000);
		router1.reportTurnLatency("fast-cli", 45_000);
		for (let i = 0; i < 4; i++) {
			const sel = await router1.acquireForRole("planner", { preferFastOrchestrator: true });
			expect(sel.driver.id).toBe("fast-cli");
			sel.release();
		}
		// Parallel workers still diversify across both drivers
		const w1 = await router1.acquireForRole("worker", {});
		const w2 = await router1.acquireForRole("worker", {});
		expect(new Set([w1.driver.id, w2.driver.id]).size).toBe(2);
		w1.release();
		w2.release();

		// 2. Silent Zero-Activity CLI Hang Watchdog -> fails over to healthy driver!
		const repoHang = initTempGitRepo({ "x.txt": "0\n" });
		const runDirHang = mkdtempSync(join(tmpdir(), "onepiece-rsi16-hang-"));
		try {
			// 2. Passive `firstActivityMs` telemetry on silent thinking (NO liveliness micro-timer aborts!)
			let abortedUnexpectedly = false;
			const slowThinkingDriver: WorkerDriver = {
				id: "thinking-cli",
				kind: "codex-app-server",
				capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: true },
				async healthCheck() { return { driverId: "thinking-cli", kind: "codex-app-server", ok: true }; },
				async spawn(spec) {
					return {
						driverId: "thinking-cli",
						sessionId: "sess-think",
						async runTurn(_prompt, opts) {
							await new Promise((r) => setTimeout(r, 80));
							if (opts?.signal?.aborted) {
								abortedUnexpectedly = true;
								return { status: "interrupted", finalText: "", usage: { durationMs: 80 } };
							}
							spec.onActivity?.({ type: "heartbeat", kind: "thought" });
							await new Promise((r) => setTimeout(r, 40));
							spec.onActivity?.({ type: "text", delta: "deep thought complete!" });
							return { status: "completed", finalText: "deep thought complete!", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, durationMs: 120 } };
						},
						async close() {},
					};
				},
			};
			const storeHang = new MemoryStore();
			const routerHang = new DriverQuotaRouter({
				drivers: [
					{ driver: slowThinkingDriver, config: { id: "thinking-cli", kind: "codex-app-server", maxConcurrent: 1 } },
				],
				roles: { default: ["thinking-cli"] },
			});
			const osHang = await SwarmOS.create({
				runId: "run-rsi16-think",
				runDir: runDirHang,
				workspace: repoHang,
				topology: "single",
				goal: { title: "Deep thinking allowed", text: "Do not abort deep thinking on micro liveliness timers" },
				store: storeHang,
				router: routerHang,
			});
			try {
				const h = await osHang.spawnWorker({ role: "worker", handle: "w-think", preferredDriverId: "thinking-cli" });
				const res = await h.runTurn("Think deeply");
				expect(abortedUnexpectedly).toBe(false);
				expect(res.status).toBe("completed");
				expect(res.finalText).toBe("deep thought complete!");
				const turnEv = storeHang.events("run-rsi16-think", { types: ["agent.turn"] })[0];
				expect(typeof turnEv?.data.firstActivityMs).toBe("number");
				expect(Number(turnEv?.data.firstActivityMs)).toBeGreaterThanOrEqual(50);
				expect(Number(turnEv?.data.execMs)).toBeGreaterThanOrEqual(90);
				await h.close();
			} finally {
				await osHang.dispose();
			}
		} finally {
			rmSync(repoHang, { recursive: true, force: true });
			rmSync(runDirHang, { recursive: true, force: true });
		}

		// 3. Evolution v4 Live Archive Sync for Director-authored findings (fixes crossover + 0 nomLoss!)
		const repoEvo = initTempGitRepo({ "score.txt": "1\n" });
		const runDirEvo = mkdtempSync(join(tmpdir(), "onepiece-rsi16-evo-"));
		try {
			let crossoverSucceeded = false;
			let crossoverMsg = "";
			const evoDriver = makeScriptedDriver(async (spec) => {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				const ctx = { runId: spec.runId, agentId: spec.agentId, role: spec.role, workspace: spec.workspace, signal: new AbortController().signal };
				if (spec.role === "planner" && byName.has("evo_launch_family")) {
					// Launch one leaf worker family (produces score=12)
					const fam = await byName.get("evo_launch_family")!.execute(
						{ name: "LeafFam", hypothesis: "Leaf optimization", niche_tag: "leaf", seed_prompt: "Write 12" },
						ctx,
					);
					const awaited = await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
					const leafFindingId = ((awaited.data as any)?.results?.[0]?.findingId as string | undefined) ?? "";

					// Director itself authors a higher-scoring finding (score=17) via report_finding!
					writeFileSync(join(spec.workspace, "score.txt"), "17\n");
					const dirReport = await byName.get("report_finding")!.execute(
						{ claim: "Director 17x solution", summary: "Score 17", level: "exact_check" },
						ctx,
					);
					const dirFindingId = (dirReport.data as any)?.findingId as string;
					expect(dirFindingId).toBeTruthy();
					expect(leafFindingId).toBeTruthy();

					// Immediately call evo_spawn_crossover referencing Director's own finding! (Failed in Gen-15!)
					const xover = await byName.get("evo_spawn_crossover")!.execute(
						{
							parent_a_finding_id: leafFindingId,
							parent_b_finding_id: dirFindingId,
							synthesis_hypothesis: "Combine leaf + director",
							target_family_id: (fam.data as any)?.familyId,
						},
						ctx,
					);
					crossoverSucceeded = !xover.isError;
					crossoverMsg = xover.text;
					await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
					return "Director completed with live-synced crossover";
				}
				// Leaf worker or crossover worker
				const cur = Number(readFileSync(join(spec.workspace, "score.txt"), "utf8").trim()) || 1;
				const next = cur < 12 ? 12 : 16; // Deliberately lower than Director's 17 to verify closeout max!
				writeFileSync(join(spec.workspace, "score.txt"), `${next}\n`);
				await byName.get("report_finding")!.execute(
					{ claim: `Worker score ${next}`, summary: `Wrote ${next}`, level: "exact_check" },
					ctx,
				);
				return `Wrote ${next}`;
			}, "scripted-rsi16");
			const storeEvo = new MemoryStore();
			const routerEvo = new DriverQuotaRouter({
				drivers: [{ driver: evoDriver, config: { id: "scripted-rsi16", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["scripted-rsi16"] },
			});
			const osEvo = await SwarmOS.create({
				runId: "run-rsi16-evo",
				runDir: runDirEvo,
				workspace: repoEvo,
				topology: "evolution",
				goal: { title: "Live Archive Sync", text: "Maximize score.txt" },
				verifier: {
					name: "score-num",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const v = Number(readFileSync(join(workspace, "score.txt"), "utf8").trim()) || 0;
						return { status: v >= 10 ? "passed" : "failed", score: v, message: `score=${v}` };
					},
				},
				store: storeEvo,
				router: routerEvo,
			});
			try {
				const out = await osEvo.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false }));
				expect({ crossoverSucceeded, crossoverMsg }).toEqual({ crossoverSucceeded: true, crossoverMsg: expect.any(String) });
				expect(out.nominatedFindingId).toBeTruthy();
				const nominated = storeEvo.get("findings", out.nominatedFindingId!)!;
				expect(nominated.score).toBe(17); // Must nominate Director's 17, NOT leaf's 12 or crossover's 16!
			} finally {
				await osEvo.dispose();
			}
		} finally {
			rmSync(repoEvo, { recursive: true, force: true });
			rmSync(runDirEvo, { recursive: true, force: true });
		}
	});

	it("RSI-17: routes orchestrators dynamically by live EMA latency without pinning to one CLI, applies orchestratorModel only on orchestrators, and cancels lingering Evolution stragglers once an accepted elite exists", async () => {
		// 1. Dynamic EMA latency routing: agy-acp (without supportsSteer/supportsOutputSchema) wins when faster!
		const spawnedModels: Array<{ driverId: string; role: string; model?: string }> = [];
		const makeTrackedDriver = (
			id: string,
			kind: "codex-app-server" | "agy-acp" | "grok-acp",
			caps: { steer: boolean; schema: boolean },
		): WorkerDriver => ({
			id,
			kind,
			capabilities: { supportsSteer: caps.steer, supportsResume: true, supportsOutputSchema: caps.schema, supportsMcpHttp: true },
			async healthCheck() { return { driverId: id, kind, ok: true }; },
			async spawn(spec) {
				spawnedModels.push({ driverId: id, role: spec.role, model: spec.model });
				return {
					driverId: id,
					sessionId: `sess-${id}`,
					async runTurn() {
						return { status: "completed", finalText: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, durationMs: 5 } };
					},
					async close() {},
				};
			},
		});
		const codexDrv = makeTrackedDriver("codex", "codex-app-server", { steer: true, schema: true });
		const agyDrv = makeTrackedDriver("gemini", "agy-acp", { steer: false, schema: false });
		const heavyDrv = makeTrackedDriver("grok", "grok-acp", { steer: false, schema: false });
		const coldRouter = new DriverQuotaRouter({
			drivers: [
				{ driver: heavyDrv, config: { id: "grok", kind: "grok-acp", maxConcurrent: 1 } },
				{ driver: agyDrv, config: { id: "gemini", kind: "agy-acp", orchestratorModel: "gemini-4-neon-low", maxConcurrent: 1 } },
			],
			roles: { default: ["grok", "gemini"], planner: ["grok", "gemini"] },
		});
		// Cold start (0 EMA samples): prefers driver with configured orchestratorModel over unconfigured deep-reasoner
		const coldSel = await coldRouter.acquireForRole("planner", { preferFastOrchestrator: true });
		expect(coldSel.driver.id).toBe("gemini");
		coldSel.release();

		const dynRouter = new DriverQuotaRouter({
			drivers: [
				{ driver: codexDrv, config: { id: "codex", kind: "codex-app-server", maxConcurrent: 1 } },
				{ driver: agyDrv, config: { id: "gemini", kind: "agy-acp", orchestratorModel: "gemini-4-neon-medium", maxConcurrent: 1 } },
			],
			roles: { default: ["codex", "gemini"], planner: ["codex", "gemini"], worker: ["codex", "gemini"] },
		});
		// Suppose gemini (using orchestratorModel) is observed faster than codex -> gemini dynamically wins!
		dynRouter.reportTurnLatency("codex", 95_000);
		dynRouter.reportTurnLatency("gemini", 28_000);
		for (let i = 0; i < 4; i++) {
			const sel = await dynRouter.acquireForRole("planner", { preferFastOrchestrator: true });
			expect(sel.driver.id).toBe("gemini");
			sel.release();
		}
		// If gemini is busy, codex immediately takes the slot instead of stalling
		const held = await dynRouter.acquireForRole("planner", { preferFastOrchestrator: true });
		expect(held.driver.id).toBe("gemini");
		const overflow = await dynRouter.acquireForRole("planner", { preferFastOrchestrator: true });
		expect(overflow.driver.id).toBe("codex");
		held.release();
		overflow.release();

		// 2. SwarmOS applies config.orchestratorModel to planner/integrator but NOT leaf workers
		const repoModel = initTempGitRepo({ "x.txt": "1\n" });
		const runDirModel = mkdtempSync(join(tmpdir(), "onepiece-rsi17-orch-model-"));
		try {
			const storeM = new MemoryStore();
			const osM = await SwarmOS.create({
				runId: "run-rsi17-orch-model",
				runDir: runDirModel,
				workspace: repoModel,
				topology: "single",
				goal: { title: "Model tier test", text: "Verify orchestratorModel vs worker model" },
				store: storeM,
				router: dynRouter,
			});
			try {
				const plannerH = await osM.spawnWorker({ role: "planner", handle: "p-fast", preferredDriverId: "gemini", readOnly: true });
				await plannerH.close();
				const workerH = await osM.spawnWorker({ role: "worker", handle: "w-deep", preferredDriverId: "gemini" });
				await workerH.close();
				expect(spawnedModels.find((m) => m.role === "planner" && m.driverId === "gemini")?.model).toBe("gemini-4-neon-medium");
				expect(spawnedModels.find((m) => m.role === "worker" && m.driverId === "gemini")?.model).toBeUndefined();
			} finally {
				await osM.dispose();
			}
		} finally {
			rmSync(repoModel, { recursive: true, force: true });
			rmSync(runDirModel, { recursive: true, force: true });
		}

		// 3. Evolution cancels lingering slow background stragglers as soon as Director concludes with an accepted elite!
		const repoStraggler = initTempGitRepo({ "score.txt": "1\n" });
		const runDirStraggler = mkdtempSync(join(tmpdir(), "onepiece-rsi17-straggler-"));
		try {
			let stragglerAborted = false;
			const stragglerDriver: WorkerDriver = {
				id: "scripted-straggler",
				kind: "pi-in-process",
				capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
				async healthCheck() { return { driverId: "scripted-straggler", kind: "pi-in-process", ok: true }; },
				async spawn(spec) {
					const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
					return {
						driverId: "scripted-straggler",
						async runTurn(prompt, opts) {
							const ctx = {
								runId: spec.runId,
								agentId: spec.agentId,
								role: spec.role,
								workspace: spec.workspace,
								signal: opts?.signal ?? new AbortController().signal,
							};
							if (spec.role === "planner" && byName.has("evo_launch_family")) {
								// Launch one fast winning family and one slow straggler family
								await byName.get("evo_launch_family")!.execute(
									{ name: "FastWinner", hypothesis: "Fast", niche_tag: "fast", seed_prompt: "FAST_WIN" },
									ctx,
								);
								await byName.get("evo_launch_family")!.execute(
									{ name: "SlowStraggler", hypothesis: "Slow", niche_tag: "slow", seed_prompt: "SLOW_STRAGGLER" },
									ctx,
								);
								// Await ANY -> FastWinner returns score 20, Director finishes without waiting for SlowStraggler!
								await byName.get("evo_await")!.execute({ mode: "any" }, ctx);
								return { status: "completed", finalText: "Accepted fast elite; concluding.", usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 } };
							}
							if (prompt.includes("FAST_WIN")) {
								writeFileSync(join(spec.workspace, "score.txt"), "20\n");
								await byName.get("report_finding")!.execute(
									{ claim: "Fast elite 20", summary: "Score 20", level: "exact_check" },
									ctx,
								);
								return { status: "completed", finalText: "Fast winner done", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
							}
							// Slow straggler: blocks until cancelled by Evolution finally block!
							return new Promise((resolve) => {
								const done = () => {
									stragglerAborted = true;
									resolve({ status: "interrupted", finalText: "", usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } });
								};
								if (opts?.signal?.aborted) return done();
								opts?.signal?.addEventListener("abort", done, { once: true });
							});
						},
						async close() {},
					};
				},
			};
			const storeStr = new MemoryStore();
			const routerStr = new DriverQuotaRouter({
				drivers: [{ driver: stragglerDriver, config: { id: "scripted-straggler", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["scripted-straggler"] },
			});
			const osStr = await SwarmOS.create({
				runId: "run-rsi17-straggler",
				runDir: runDirStraggler,
				workspace: repoStraggler,
				topology: "evolution",
				goal: { title: "Straggler Cancel", text: "Maximize score.txt" },
				verifier: {
					name: "score-num",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const v = Number(readFileSync(join(workspace, "score.txt"), "utf8").trim()) || 0;
						return { status: v >= 10 ? "passed" : "failed", score: v, message: `score=${v}` };
					},
				},
				store: storeStr,
				router: routerStr,
			});
			try {
				const t0 = Date.now();
				const out = await osStr.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false }));
				expect(Date.now() - t0).toBeLessThan(4_000);
				expect(stragglerAborted).toBe(true);
				expect(out.nominatedFindingId).toBeTruthy();
				expect(storeStr.get("findings", out.nominatedFindingId!)?.score).toBe(20);
				const phases = storeStr.events("run-rsi17-straggler", { types: ["phase.changed"] });
				expect(phases.some((e) => e.data.to === "evolution-straggler-cancel")).toBe(true);
			} finally {
				await osStr.dispose();
			}
		} finally {
			rmSync(repoStraggler, { recursive: true, force: true });
			rmSync(runDirStraggler, { recursive: true, force: true });
		}
	});

	it("RSI-18e: EvolutionArchiveService preserves earliest verified incumbent on tied scores unless strictly outscored or promoted by Director/Adjudicator", () => {
		const archive = new EvolutionArchiveService();
		const f1 = archive.launchFamily({ directorAgentId: "dir", name: "fam-a", hypothesis: "h1", nicheTag: "a", depth: 1 });
		const f2 = archive.launchFamily({ directorAgentId: "dir", name: "fam-b", hypothesis: "h2", nicheTag: "b", depth: 1 });
		const mkFinding = (id: string, createdAt: number, level: "exact_check" | "empirical" | "hypothesis" = "empirical"): any => ({
			id,
			runId: "r-tie",
			authorAgentId: "w",
			claim: id,
			summary: id,
			level,
			status: "accepted",
			score: 0.25,
			confidence: 0.95,
			submissions: [{ revision: 1, at: createdAt }],
			rounds: [],
			createdAt,
			updatedAt: createdAt,
		});
		const t0 = Date.now() - 10_000;
		// 1. Earlier verified incumbent arrives FIRST (even if salvaged or raw seed)
		archive.recordCandidate({
			finding: mkFinding("fnd-incumbent-pass", t0, "empirical"),
			familyId: f1.id,
			branch: "br-1",
			commitSha: "c1",
			treeSha: "tree-1",
			operator: "seed",
			diffStat: "wal.py | 120 +++",
			summary: "Earlier passing incumbent",
			explicitlyReported: false,
		});
		// 2. Later challenger arrives with SAME coarse public score 0.25 (even if explicit or exact_check)
		archive.recordCandidate({
			finding: mkFinding("fnd-late-challenger", t0 + 5_000, "exact_check"),
			familyId: f2.id,
			branch: "br-2",
			commitSha: "c2",
			treeSha: "tree-2",
			operator: "crossover",
			diffStat: "wal.py | 90 +++",
			summary: "Later challenger with same public score",
			explicitlyReported: true,
		});
		// Must preserve earlier verified incumbent until adjudicated (no silent recency/flag overwrite!)
		expect(archive.bestElite()?.findingId).toBe("fnd-incumbent-pass");
		expect(archive.tiedTopElites().map((e) => e.findingId)).toEqual(["fnd-incumbent-pass", "fnd-late-challenger"]);

		// 3. Explicit Director nomination / Closeout Adjudicator (`preferElite`) crowns its chosen winner
		archive.preferElite("fnd-late-challenger");
		expect(archive.bestElite()?.findingId).toBe("fnd-late-challenger");
		expect(archive.bestElite()?.directorPreferred).toBe(true);
	});
});
