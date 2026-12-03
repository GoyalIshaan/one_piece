import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type DecisionAnswer,
	MemoryStore,
	type WorkerDriver,
	type WorkerSession,
	type WorkerSpawnSpec,
} from "@one-piece/core";
import { DriverQuotaRouter, MockDecisionClient } from "@one-piece/drivers";
import {
	type AdaptiveDelegateName,
	adaptiveTopology,
	resolveAdaptiveExecutionPlan,
	SwarmOS,
} from "../src/index.ts";

function initTempGitRepo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "onepiece-adaptive-rec-"));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@onepiece.dev"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "OnePieceTest"], { cwd: dir });
	for (const [rel, content] of Object.entries(files)) {
		const full = join(dir, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	execFileSync("git", ["add", "-A"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
	return dir;
}

function makeScriptedDriver(
	onTurn: (spec: WorkerSpawnSpec, prompt: string) => Promise<string>,
	id = "scripted-adaptive",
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
					return { status: "completed", finalText: text, usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 } };
				},
				async close() {},
			};
		},
	};
}

describe("Adaptive Meta-Router: Universal Recursion & 6-Way Routing Calibration", () => {
	it("calibrates 6-way Jev topology routing confidence (~0.26-0.33 accepted) while respecting explicit minConfidence overrides", async () => {
		const repo = initTempGitRepo({
			"packages/a/m1.ts": "export const a = 1;\n",
			"packages/b/m2.ts": "export const b = 2;\n",
			"packages/c/m3.ts": "export const c = 3;\n",
		});
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-adapt-conf-"));
		const store = new MemoryStore();

		try {
			const mkClient = (choice: AdaptiveDelegateName, confidence: number) =>
				new MockDecisionClient((): Record<string, DecisionAnswer> => ({
					initial_topology: {
						type: "choice",
						choice,
						confidence,
						probabilities: { [choice]: 0.40, "elastic-phase": 0.35, evolution: 0.10, "recursive-planners": 0.05, "pull-refinery": 0.05, "substrate-peers": 0.05 },
					},
					enable_wave1_field_guide: { type: "noul", noul: 0.4, confidence: 0.2 },
					enable_llm_dreaming: { type: "noul", noul: 0.4, confidence: 0.2 },
					enable_board: { type: "noul", noul: 0.8, confidence: 0.7 },
					estimate_first_principles_bound: { type: "noul", noul: 0.2, confidence: 0.6 },
					initial_width_tier: { type: "choice", choice: "balanced", confidence: 0.4, probabilities: { narrow: 0.3, balanced: 0.4, wide: 0.3 } },
				}));

			const driver = makeScriptedDriver(async () => "ok");
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-adaptive", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["scripted-adaptive"] },
			});

			// 1. Typical 6-way Jev confidence (0.29) is accepted instead of falling back to static elastic-phase!
			const os1 = await SwarmOS.create({
				runId: "run-conf-1",
				runDir: join(runDir, "r1"),
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Fix issue", text: "Fix bug across packages" },
				decisionClient: mkClient("hierarchy", 0.29),
				store,
				router,
			});
			try {
				const plan = await resolveAdaptiveExecutionPlan(os1, {
					workspaceDir: os1.worktrees.trunkPath,
					goal: "Fix bug across packages",
					hasSeatConfigs: false,
				});
				expect(plan.source).toBe("decision-model");
				expect(plan.delegate).toBe("hierarchy");

				// Explicit minConfidence override (0.60) is respected -> falls back
				const strictPlan = await resolveAdaptiveExecutionPlan(os1, {
					workspaceDir: os1.worktrees.trunkPath,
					goal: "Fix bug across packages",
					hasSeatConfigs: false,
					minConfidence: 0.6,
				});
				expect(strictPlan.source).toBe("structural-heuristic");
				expect(strictPlan.delegate).toBe("elastic-phase");
			} finally {
				await os1.dispose();
			}

			// 2. Near-uniform 6-way confidence (0.20 < 0.25) cleanly falls back to structural heuristic
			const os2 = await SwarmOS.create({
				runId: "run-conf-2",
				runDir: join(runDir, "r2"),
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Fix issue", text: "Fix bug across packages" },
				decisionClient: mkClient("pull-refinery", 0.20),
				store,
				router,
			});
			try {
				const plan = await resolveAdaptiveExecutionPlan(os2, {
					workspaceDir: os2.worktrees.trunkPath,
					goal: "Fix bug across packages",
					hasSeatConfigs: false,
				});
				expect(plan.source).toBe("structural-heuristic");
				expect(plan.delegate).toBe("elastic-phase");
			} finally {
				await os2.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("runs recursive elastic-phase under adaptive: lane leads spawn child workers and nested sub-topologies (inheriting recursion) and Phase 4 assembles all descendant branches", async () => {
		const repo = initTempGitRepo({
			"a.txt": "0\n",
			"b.txt": "0\n",
		});
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-adapt-elastic-rec-"));
		const store = new MemoryStore();
		const observedToolsByHandle = new Map<string, string[]>();

		try {
			const decisionClient = new MockDecisionClient((): Record<string, DecisionAnswer> => ({
				initial_topology: { type: "choice", choice: "elastic-phase", confidence: 0.29, probabilities: { "elastic-phase": 0.4, hierarchy: 0.35 } },
				enable_wave1_field_guide: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_llm_dreaming: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_board: { type: "noul", noul: 0.8, confidence: 0.8 },
				estimate_first_principles_bound: { type: "noul", noul: 0.1, confidence: 0.8 },
				initial_width_tier: { type: "choice", choice: "narrow", confidence: 0.8, probabilities: { narrow: 0.8, balanced: 0.2 } },
			}));

			const driver = makeScriptedDriver(async (spec, prompt) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const toolNames = (spec.tools ?? []).map((t) => t.name);
				observedToolsByHandle.set(handle, toolNames);
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};

				if (handle === "scout") {
					return JSON.stringify({
						lanes: [
							{ title: "Lane A", description: "Solve a.txt", owned_paths: ["a.txt"], cross_contracts: [] },
							{ title: "Lane B", description: "Solve b.txt", owned_paths: ["b.txt"], cross_contracts: [] },
						],
					});
				}
				if (handle === "lane-1") {
					const spawnAgents = spec.tools?.find((t) => t.name === "spawn_agents")!;
					const awaitAgents = spec.tools?.find((t) => t.name === "await_agents")!;
					await spawnAgents.execute(
						{ agents: [{ role: "worker", handle: "child-a", prompt: "Write solved-a to a.txt" }] },
						ctx,
					);
					await awaitAgents.execute({ mode: "all" }, ctx);
					return "Lane 1 delegated to child-a";
				}
				if (handle === "lane-2") {
					const spawnTopo = spec.tools?.find((t) => t.name === "spawn_topology")!;
					const awaitAgents = spec.tools?.find((t) => t.name === "await_agents")!;
					const launched = await spawnTopo.execute(
						{ topology: "pull-refinery", handle: "sub-refinery-b", goal: "Solve b.txt recursively" },
						ctx,
					);
					const subId = (launched.data as { agentId?: string } | undefined)?.agentId;
					await awaitAgents.execute({ agent_ids: subId ? [subId] : undefined, mode: "all" }, ctx);
					return "Lane 2 delegated to nested pull-refinery";
				}
				if (handle === "child-a") {
					writeFileSync(join(spec.workspace, "a.txt"), "solved-a\n");
					return "child-a solved a.txt";
				}
				if (handle === "refinery-sharder") {
					return JSON.stringify({
						tasks: [{ key: "tb", title: "Solve B", description: "Write solved-b to b.txt", depends_on: [], owned_paths: ["b.txt"], acceptance_criteria: [] }],
					});
				}
				if (handle.startsWith("ticket-")) {
					writeFileSync(join(spec.workspace, "b.txt"), "solved-b\n");
					return "ticket lead solved b.txt";
				}
				if (prompt.includes("Solve")) {
					return "noop";
				}
				return "done";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-adaptive", kind: "pi-in-process", maxConcurrent: 6 } }],
				roles: { default: ["scripted-adaptive"], planner: ["scripted-adaptive"], worker: ["scripted-adaptive"], integrator: ["scripted-adaptive"] },
			});

			const os = await SwarmOS.create({
				runId: "run-adapt-elastic-rec",
				runDir,
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Solve A and B", text: "Update a.txt and b.txt" },
				verifier: {
					name: "ab-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = readFileSync(join(workspace, "a.txt"), "utf8").trim() === "solved-a";
						const b = readFileSync(join(workspace, "b.txt"), "utf8").trim() === "solved-b";
						return { status: a && b ? "passed" : "failed", score: (a ? 0.5 : 0) + (b ? 0.5 : 0), message: `a=${a},b=${b}` };
					},
				},
				decisionClient,
				store,
				router,
			});

			try {
				const out = await os.execute(adaptiveTopology({ peers: 2, enableSemanticRepair: false, enableMidRunMorph: false }));
				expect(out.status).toBe("done");
				expect(out.nominatedFindingId).toBeTruthy();

				// Scout, lane-1, lane-2, AND nested pull-refinery sharder + ticket lead ALL received recursive spawn tools!
				for (const h of ["scout", "lane-1", "lane-2", "refinery-sharder"]) {
					expect(observedToolsByHandle.get(h)).toContain("spawn_agents");
					expect(observedToolsByHandle.get(h)).toContain("spawn_topology");
				}
				const ticketEntry = [...observedToolsByHandle.entries()].find(([h]) => h.startsWith("ticket-"));
				expect(ticketEntry).toBeDefined();
				expect(ticketEntry![1]).toContain("spawn_agents");
				expect(ticketEntry![1]).toContain("spawn_topology");

				// Leaf worker child-a still strictly denied spawn tools (2-role invariant preserved)
				expect(observedToolsByHandle.get("child-a")).not.toContain("spawn_agents");
				expect(observedToolsByHandle.get("child-a")).not.toContain("spawn_topology");

				// Both recursive descendant branches landed cleanly on trunk!
				expect(readFileSync(join(os.worktrees.trunkPath, "a.txt"), "utf8").trim()).toBe("solved-a");
				expect(readFileSync(join(os.worktrees.trunkPath, "b.txt"), "utf8").trim()).toBe("solved-b");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("runs recursive pull-refinery under adaptive and merges child branches spawned by ticket leads", async () => {
		const repo = initTempGitRepo({ "a.txt": "0\n", "b.txt": "0\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-adapt-refinery-rec-"));
		const store = new MemoryStore();

		try {
			const decisionClient = new MockDecisionClient((): Record<string, DecisionAnswer> => ({
				initial_topology: { type: "choice", choice: "pull-refinery", confidence: 0.31, probabilities: { "pull-refinery": 0.42 } },
				enable_wave1_field_guide: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_llm_dreaming: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_board: { type: "noul", noul: 0.8, confidence: 0.8 },
				estimate_first_principles_bound: { type: "noul", noul: 0.1, confidence: 0.8 },
				initial_width_tier: { type: "choice", choice: "narrow", confidence: 0.8, probabilities: { narrow: 0.8 } },
			}));

			const driver = makeScriptedDriver(async (spec, prompt) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};
				if (handle === "refinery-sharder") {
					expect((spec.tools ?? []).map((t) => t.name)).toContain("spawn_topology");
					return JSON.stringify({
						tasks: [
							{ key: "t1", title: "Ticket A", description: "Update a.txt", depends_on: [], owned_paths: ["a.txt"], acceptance_criteria: [] },
							{ key: "t2", title: "Ticket B", description: "Update b.txt", depends_on: [], owned_paths: ["b.txt"], acceptance_criteria: [] },
						],
					});
				}
				if (handle.startsWith("ticket-") && prompt.includes("Ticket A")) {
					const spawnAgents = spec.tools?.find((t) => t.name === "spawn_agents")!;
					const awaitAgents = spec.tools?.find((t) => t.name === "await_agents")!;
					expect(spawnAgents).toBeDefined();
					await spawnAgents.execute(
						{ agents: [{ role: "worker", handle: "ref-child-a", prompt: "Write a.txt = solved-a" }] },
						ctx,
					);
					await awaitAgents.execute({ mode: "all" }, ctx);
					return "Delegated Ticket A to ref-child-a";
				}
				if (handle === "ref-child-a") {
					writeFileSync(join(spec.workspace, "a.txt"), "solved-a\n");
					return "ref-child-a done";
				}
				if (handle.startsWith("ticket-") && prompt.includes("Ticket B")) {
					writeFileSync(join(spec.workspace, "b.txt"), "solved-b\n");
					return "Ticket B done directly";
				}
				return "done";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-adaptive", kind: "pi-in-process", maxConcurrent: 6 } }],
				roles: { default: ["scripted-adaptive"], planner: ["scripted-adaptive"], worker: ["scripted-adaptive"], integrator: ["scripted-adaptive"] },
			});

			const os = await SwarmOS.create({
				runId: "run-adapt-refinery-rec",
				runDir,
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Solve A and B", text: "Update a.txt and b.txt" },
				verifier: {
					name: "ab-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = readFileSync(join(workspace, "a.txt"), "utf8").trim() === "solved-a";
						const b = readFileSync(join(workspace, "b.txt"), "utf8").trim() === "solved-b";
						return { status: a && b ? "passed" : "failed", score: (a ? 0.5 : 0) + (b ? 0.5 : 0), message: `a=${a},b=${b}` };
					},
				},
				decisionClient,
				store,
				router,
			});

			try {
				const out = await os.execute(adaptiveTopology({ peers: 2, enableSemanticRepair: false, enableMidRunMorph: false }));
				expect(out.status).toBe("done");
				expect(out.nominatedFindingId).toBeTruthy();
				expect(readFileSync(join(os.worktrees.trunkPath, "a.txt"), "utf8").trim()).toBe("solved-a");
				expect(readFileSync(join(os.worktrees.trunkPath, "b.txt"), "utf8").trim()).toBe("solved-b");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("runs recursive substrate-peers under adaptive, inherits deniedReadPaths to spawned children, and assembles descendant branches onto trunk", async () => {
		const repo = initTempGitRepo({
			"a.txt": "0\n",
			"b.txt": "0\n",
			"secret_b/data.txt": "top-secret\n",
		});
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-adapt-peers-rec-"));
		const store = new MemoryStore();
		let childDeniedPaths: readonly string[] | undefined;

		try {
			const decisionClient = new MockDecisionClient((): Record<string, DecisionAnswer> => ({
				initial_topology: { type: "choice", choice: "substrate-peers", confidence: 0.30, probabilities: { "substrate-peers": 0.42 } },
				enable_wave1_field_guide: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_llm_dreaming: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_board: { type: "noul", noul: 0.9, confidence: 0.9 },
				estimate_first_principles_bound: { type: "noul", noul: 0.1, confidence: 0.8 },
				initial_width_tier: { type: "choice", choice: "narrow", confidence: 0.8, probabilities: { narrow: 0.8 } },
			}));

			const driver = makeScriptedDriver(async (spec) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};
				if (handle === "seat-1") {
					const spawnAgents = spec.tools?.find((t) => t.name === "spawn_agents")!;
					const awaitAgents = spec.tools?.find((t) => t.name === "await_agents")!;
					expect(spawnAgents).toBeDefined();
					await spawnAgents.execute(
						{ agents: [{ role: "worker", handle: "seat1-child", prompt: "Write a.txt = solved-a" }] },
						ctx,
					);
					await awaitAgents.execute({ mode: "all" }, ctx);
					return "seat-1 delegated to seat1-child";
				}
				if (handle === "seat1-child") {
					childDeniedPaths = spec.deniedReadPaths;
					writeFileSync(join(spec.workspace, "a.txt"), "solved-a\n");
					return "seat1-child solved a.txt";
				}
				if (handle === "seat-2") {
					writeFileSync(join(spec.workspace, "b.txt"), "solved-b\n");
					return "seat-2 solved b.txt";
				}
				return "done";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-adaptive", kind: "pi-in-process", maxConcurrent: 6 } }],
				roles: { default: ["scripted-adaptive"], planner: ["scripted-adaptive"], worker: ["scripted-adaptive"] },
			});

			const deniedPath = join(repo, "secret_b");
			const os = await SwarmOS.create({
				runId: "run-adapt-peers-rec",
				runDir,
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Sharded solve", text: "Update a.txt and b.txt" },
				verifier: {
					name: "ab-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = readFileSync(join(workspace, "a.txt"), "utf8").trim() === "solved-a";
						const b = readFileSync(join(workspace, "b.txt"), "utf8").trim() === "solved-b";
						return { status: a && b ? "passed" : "failed", score: (a ? 0.5 : 0) + (b ? 0.5 : 0), message: `a=${a},b=${b}` };
					},
				},
				decisionClient,
				store,
				router,
			});

			try {
				const out = await os.execute(
					adaptiveTopology({
						seatConfigs: [
							{ handle: "seat-1", seatPrompt: "Own a.txt", deniedReadPaths: [deniedPath] },
							{ handle: "seat-2", seatPrompt: "Own b.txt" },
						],
						enableSemanticRepair: false,
						enableMidRunMorph: false,
					}),
				);
				expect(out.status).toBe("done");
				expect(out.nominatedFindingId).toBeTruthy();
				expect(childDeniedPaths).toContain(deniedPath);
				expect(readFileSync(join(os.worktrees.trunkPath, "a.txt"), "utf8").trim()).toBe("solved-a");
				expect(readFileSync(join(os.worktrees.trunkPath, "b.txt"), "utf8").trim()).toBe("solved-b");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("runs recursive hierarchy under adaptive when planner delegates directly via spawn_agents without JSON subtasks", async () => {
		const repo = initTempGitRepo({ "a.txt": "0\n", "b.txt": "0\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-adapt-hier-rec-"));
		const store = new MemoryStore();

		try {
			const decisionClient = new MockDecisionClient((): Record<string, DecisionAnswer> => ({
				initial_topology: { type: "choice", choice: "hierarchy", confidence: 0.27, probabilities: { hierarchy: 0.39, "elastic-phase": 0.35 } },
				enable_wave1_field_guide: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_llm_dreaming: { type: "noul", noul: 0.1, confidence: 0.8 },
				enable_board: { type: "noul", noul: 0.8, confidence: 0.8 },
				estimate_first_principles_bound: { type: "noul", noul: 0.1, confidence: 0.8 },
				initial_width_tier: { type: "choice", choice: "narrow", confidence: 0.8, probabilities: { narrow: 0.8 } },
			}));

			const driver = makeScriptedDriver(async (spec) => {
				const handle = store.get("agents", spec.agentId)?.handle ?? "";
				const ctx = {
					runId: spec.runId,
					agentId: spec.agentId,
					role: spec.role,
					workspace: spec.workspace,
					signal: new AbortController().signal,
				};
				if (spec.role === "planner") {
					const spawnAgents = spec.tools?.find((t) => t.name === "spawn_agents")!;
					const awaitAgents = spec.tools?.find((t) => t.name === "await_agents")!;
					expect(spawnAgents).toBeDefined();
					expect(spec.tools?.find((t) => t.name === "spawn_topology")).toBeDefined();
					await spawnAgents.execute(
						{
							agents: [
								{ role: "worker", handle: "hier-child-a", prompt: "Solve a.txt" },
								{ role: "worker", handle: "hier-child-b", prompt: "Solve b.txt" },
							],
						},
						ctx,
					);
					await awaitAgents.execute({ mode: "all" }, ctx);
					return "Delegated directly via recursive spawn_agents.";
				}
				if (handle === "hier-child-a") {
					writeFileSync(join(spec.workspace, "a.txt"), "solved-a\n");
					return "hier-child-a done";
				}
				if (handle === "hier-child-b") {
					writeFileSync(join(spec.workspace, "b.txt"), "solved-b\n");
					return "hier-child-b done";
				}
				return "done";
			});

			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "scripted-adaptive", kind: "pi-in-process", maxConcurrent: 6 } }],
				roles: { default: ["scripted-adaptive"], planner: ["scripted-adaptive"], worker: ["scripted-adaptive"], integrator: ["scripted-adaptive"] },
			});

			const os = await SwarmOS.create({
				runId: "run-adapt-hier-rec",
				runDir,
				workspace: repo,
				topology: "adaptive",
				goal: { title: "Solve A and B", text: "Update a.txt and b.txt" },
				verifier: {
					name: "ab-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const a = readFileSync(join(workspace, "a.txt"), "utf8").trim() === "solved-a";
						const b = readFileSync(join(workspace, "b.txt"), "utf8").trim() === "solved-b";
						return { status: a && b ? "passed" : "failed", score: (a ? 0.5 : 0) + (b ? 0.5 : 0), message: `a=${a},b=${b}` };
					},
				},
				decisionClient,
				store,
				router,
			});

			try {
				const out = await os.execute(adaptiveTopology({ peers: 2, enableMidRunMorph: false }));
				expect(out.status).toBe("done");
				expect(out.nominatedFindingId).toBeTruthy();
				expect(readFileSync(join(os.worktrees.trunkPath, "a.txt"), "utf8").trim()).toBe("solved-a");
				expect(readFileSync(join(os.worktrees.trunkPath, "b.txt"), "utf8").trim()).toBe("solved-b");
				// No redundant fallback "Execute goal" task was created!
				expect(store.list("tasks", { runId: "run-adapt-hier-rec" })).toHaveLength(0);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});
});
