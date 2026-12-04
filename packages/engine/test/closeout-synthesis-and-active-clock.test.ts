import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
	EventBus,
	MemoryStore,
	Redactor,
	type TopologyPlugin,
	type WorkerDriver,
	type WorkerSession,
	type WorkerSpawnSpec,
} from "@one-piece/core";
import { DriverQuotaRouter } from "@one-piece/drivers";
import { evolutionTopology, SwarmOS, TriggerEngine } from "../src/index.ts";

function initTempGitRepo(files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "onepiece-closeout-test-"));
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

describe("SwarmOS closeoutSignal unblocking, wait-excluded active clock, role-scoped limits & Unified Evolution Director", () => {
	it("allows planner/reviewer/integrator with allowDuringCloseout=true under closeoutSignal after workAbort fires, while rejecting workers", async () => {
		const repo = initTempGitRepo({ "app.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-closeout-sig-run-"));
		const store = new MemoryStore();

		const driver: WorkerDriver = {
			id: "closeout-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "closeout-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				return {
					driverId: "closeout-driver",
					async runTurn(prompt, opts) {
						if (opts?.signal?.aborted) {
							return { status: "interrupted", finalText: "" };
						}
						return {
							status: "completed",
							finalText: `ran:${spec.role}:${prompt.slice(0, 24)}`,
							usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
						};
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "closeout-driver", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["closeout-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-closeout-sig",
				runDir,
				workspace: repo,
				topology: "custom",
				goal: { title: "Closeout signal test", text: "Test allowDuringCloseout" },
				budget: { tokens: 50 },
				closeoutGraceMs: 10_000,
				store,
				router,
			});

			let plannerRanAfterWorkAbort = false;
			let workerRejectedAfterWorkAbort = false;
			let closeoutFlagOnWorkerRejected = false;

			const plugin: TopologyPlugin = {
				name: "custom",
				description: "test",
				async run(api, { signal, closeoutSignal }) {
					// Trigger token budget cutoff so workAbort fires while closeoutSignal stays live!
					const w1 = await api.spawnWorker({ role: "worker", handle: "w1" });
					await w1.runTurn("burn tokens over cap");
					await w1.close();
					expect(signal.aborted).toBe(true);
					expect(closeoutSignal?.aborted).toBe(false);

					// Normal exploration worker MUST be rejected now
					try {
						await api.spawnWorker({ role: "worker", handle: "w2-blocked" });
					} catch {
						workerRejectedAfterWorkAbort = true;
					}

					// Role "worker" cannot abuse allowDuringCloseout at runtime
					try {
						await api.spawnWorker({ role: "worker", handle: "w3-bad", allowDuringCloseout: true as never });
					} catch {
						closeoutFlagOnWorkerRejected = true;
					}

					// Authorized closeout planner MUST spawn & complete cleanly under closeoutSignal!
					const dir = await api.spawnWorker({
						role: "planner",
						handle: "closeout-director",
						workspace: api.worktrees.trunkPath,
						readOnly: true,
						allowDuringCloseout: true,
					});
					const res = await dir.runTurn("Wrap up candidates", { signal: closeoutSignal });
					await dir.close();
					plannerRanAfterWorkAbort = res.status === "completed" && res.finalText.startsWith("ran:planner:");
					return { status: "done", summary: "ok" };
				},
			};

			try {
				const out = await os.execute(plugin);
				expect(out.status).toBe("done");
				expect(workerRejectedAfterWorkAbort).toBe(true);
				expect(closeoutFlagOnWorkerRejected).toBe(true);
				expect(plannerRanAfterWorkAbort).toBe(true);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("excludes provider wait / rate-limit backoff time from activeSeconds and records waited_ms separately", async () => {
		const repo = initTempGitRepo({ "app.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-active-clock-run-"));
		const store = new MemoryStore();
		let attempts = 0;

		const driver: WorkerDriver = {
			id: "rate-limited-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "rate-limited-driver", kind: "pi-in-process" };
			},
			async spawn(): Promise<WorkerSession> {
				return {
					driverId: "rate-limited-driver",
					async runTurn(_prompt, opts) {
						attempts += 1;
						if (attempts === 1) {
							// Trigger a 2.3s Class-1 backoff wait — longer than the 2s activeSeconds budget!
							return {
								status: "rate_limited",
								finalText: "",
								error: "429 retry later",
								quotaError: { kind: "transient_rpm", retryAfterMs: 2_300, raw: "429" },
							};
						}
						if (opts?.signal?.aborted) {
							return { status: "interrupted", finalText: "" };
						}
						await delay(40);
						return {
							status: "completed",
							finalText: "completed after wait",
							usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20, durationMs: 40 },
						};
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "rate-limited-driver", kind: "pi-in-process", maxConcurrent: 1 } }],
				roles: { default: ["rate-limited-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-active-clock",
				runDir,
				workspace: repo,
				topology: "custom",
				goal: { title: "Active clock", text: "Do not count wait time" },
				activeSeconds: 2,
				store,
				router,
			});

			let finalStatus = "";
			const plugin: TopologyPlugin = {
				name: "custom",
				description: "active clock test",
				async run(api, { signal }) {
					const w = await api.spawnWorker({ role: "worker", handle: "w-wait" });
					const r = await w.runTurn("run", { signal });
					finalStatus = r.status;
					await w.close();
					return { status: "done", summary: "completed" };
				},
			};

			try {
				const out = await os.execute(plugin);
				expect(out.status).toBe("done");
				expect(finalStatus).toBe("completed");
				expect(attempts).toBe(2);
				const runDoc = store.get("runs", "run-active-clock")!;
				expect((runDoc.spent.waited_ms ?? 0)).toBeGreaterThanOrEqual(2_100);
				expect((runDoc.spent.active_ms ?? 0)).toBeLessThan(1_800);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("pauses macro active clock when Director is parked in evo_await while workers wait on provider cooldown, separating execMs vs providerWaitMs vs parkedWaitMs per agent", async () => {
		const repo = initTempGitRepo({ "app.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-parked-clock-run-"));
		const store = new MemoryStore();
		let workerAttempt = 0;

		const driver: WorkerDriver = {
			id: "cooldown-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema: false, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "cooldown-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "cooldown-driver",
					async runTurn(_prompt, opts) {
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};
						if (spec.role === "planner") {
							await byName.get("evo_launch_family")!.execute(
								{ name: "Fam1", hypothesis: "Solve", niche_tag: "f1", seed_prompt: "SOLVE_NOW" },
								ctx,
							);
							// Park Director while worker waits on temporary cooldown!
							await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
							return { status: "completed", finalText: "director done", usage: { totalTokens: 50 } };
						}
						workerAttempt += 1;
						if (workerAttempt === 1) {
							// Trigger temporary 400ms cooldown on the sole driver!
							return {
								status: "rate_limited",
								finalText: "",
								error: "window exhausted temporarily",
								quotaError: { kind: "window_exhausted", resetAtMs: Date.now() + 350, raw: "window exhausted" },
							};
						}
						await delay(120);
						writeFileSync(join(spec.workspace, "app.txt"), "SOLVED\n");
						await byName.get("report_finding")!.execute(
							{ claim: "Solved after cooldown", summary: "Done", level: "exact_check", score: 1.0 },
							ctx,
						);
						return { status: "completed", finalText: "worker done", usage: { totalTokens: 80 } };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "cooldown-driver", kind: "pi-in-process", maxConcurrent: 2 } }],
				roles: { default: ["cooldown-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-parked-clock",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "Parked active clock + cooldown wait", text: "Solve app.txt" },
				activeSeconds: 2,
				verifier: {
					name: "app-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const ok = readFileSync(join(workspace, "app.txt"), "utf8").trim() === "SOLVED";
						return { status: ok ? "passed" : "failed", score: ok ? 1 : 0, message: ok ? "ok" : "base" };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
				expect(out.status).toBe("done");
				// Note: DriverQuotaRouter waited out temporary cooldown instead of failing immediately!
				const agents = store.list("agents", { runId: "run-parked-clock" });
				const dir = agents.find((a) => a.handle === "evolution-director")!;
				const leaf = agents.find((a) => a.role === "worker")!;
				expect(dir.spent.parked_wait_ms).toBeGreaterThanOrEqual(250);
				// Director's actual exec_ms MUST exclude its parked wait time!
				expect(dir.spent.exec_ms).toBeLessThan(dir.spent.parked_wait_ms!);
				expect(leaf.spent.provider_wait_ms).toBeGreaterThanOrEqual(0);
				const finishedEv = store.events("run-parked-clock", { types: ["run.finished"] })[0];
				expect(Number(finishedEv?.data.parkedWaitedMs)).toBeGreaterThanOrEqual(250);
				// Verify no duplicate run.closing events
				const closingEvents = store.events("run-parked-clock", { types: ["run.closing"] });
				expect(closingEvents.length).toBeLessThanOrEqual(1);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("Unified Evolution Director exposes lazy worktree pointers + evo_checkout_candidate and wraps up in its SAME session after workAbort (no separate closeout judge)", async () => {
		const repo = initTempGitRepo({ "impl.py": "def solve():\n    return ''\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-evo-unified-pick-"));
		const store = new MemoryStore();
		let directorTurnCount = 0;
		let archiveStatusHadWorktrees = false;
		let checkoutDirVerified = false;
		let wrapUpSawMountedCheckoutAndPairwise = false;
		let pickedGoodId = "";
		let mountedCheckoutPath = "";

		const driver: WorkerDriver = {
			id: "evo-unified-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "evo-unified-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "evo-unified-driver",
					async runTurn(prompt, opts) {
						const handle = store.get("agents", spec.agentId)?.handle ?? "";
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};

						if (handle === "evolution-director") {
							directorTurnCount += 1;
							if (directorTurnCount === 1) {
								await byName.get("evo_launch_family")!.execute(
									{ name: "BuggyExplicit", hypothesis: "Fast", niche_tag: "fast", seed_prompt: "WRITE_BUGGY" },
									ctx,
								);
								await byName.get("evo_launch_family")!.execute(
									{ name: "CompleteSalvaged", hypothesis: "Careful", niche_tag: "careful", seed_prompt: "WRITE_GOOD" },
									ctx,
								);
								const statusRes = await byName.get("evo_archive_status")!.execute({}, ctx);
								archiveStatusHadWorktrees = statusRes.text.includes("Family Worktrees");
								await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
								return {
									status: "completed",
									finalText: "Collected two families",
									usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
								};
							}
							// Turn 2: SAME Director session runs 100% lazy-pull wrap-up under closeoutSignal after workAbort!
							wrapUpSawMountedCheckoutAndPairwise =
								prompt.includes("checkout=") &&
								!prompt.includes("Compact Pairwise Diff") &&
								prompt.includes("did NOT discriminate correctness");
							const ids = [...prompt.matchAll(/finding_id=([^\s,)]+)/g)].map((m) => m[1]!);
							// Use lazy evo_checkout_candidate tool to verify actual code on disk!
							for (const fid of ids) {
								const co = await byName.get("evo_checkout_candidate")!.execute({ branch_or_finding_id: fid }, ctx);
								const dir = (co.data as any)?.checkoutDir as string | undefined;
								if (dir && existsSync(join(dir, "impl.py"))) {
									const body = readFileSync(join(dir, "impl.py"), "utf8");
									if (body.includes("masked_min_tokens")) {
										pickedGoodId = fid;
										mountedCheckoutPath = dir;
										checkoutDirVerified = true;
									}
								}
							}
							await byName.get("evo_nominate")!.execute(
								{ finding_id: pickedGoodId, rationale: "Verified masked_min_tokens in mounted checkout" },
								ctx,
							);
							return {
								status: "completed",
								finalText: `Nominated ${pickedGoodId}`,
								usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
							};
						}

						if (prompt.includes("WRITE_BUGGY")) {
							writeFileSync(join(spec.workspace, "impl.py"), "def solve():\n    return 'buggy_early_eos'\n");
							await byName.get("report_finding")!.execute(
								{ claim: "Explicit quick fix", summary: "Quick fix", level: "exact_check" },
								ctx,
							);
							return { status: "completed", finalText: "done buggy", usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 } };
						}

						if (prompt.includes("WRITE_GOOD")) {
							writeFileSync(join(spec.workspace, "impl.py"), "def solve():\n    return 'masked_min_tokens'\n");
							// Trips token cap -> workAbort fires BEFORE Director wrap-up!
							return {
								status: "interrupted",
								finalText: "Salvaged complete implementation",
								usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1_000 },
							};
						}

						return { status: "completed", finalText: "noop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "evo-unified-driver", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["evo-unified-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-evo-unified-pick",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "Pick stronger tied candidate", text: "Ensure min_new_tokens masks early EOS" },
				budget: { tokens: 1_000 },
				closeoutGraceMs: 15_000,
				verifier: {
					name: "coarse-025",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const body = readFileSync(join(workspace, "impl.py"), "utf8");
						return body.includes("return ''")
							? { status: "failed", score: 0, message: "unchanged" }
							: { status: "passed", score: 0.25, message: "file changed" };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
				expect(directorTurnCount).toBe(2); // Reused the SAME Director session!
				expect(archiveStatusHadWorktrees).toBe(true);
				expect(wrapUpSawMountedCheckoutAndPairwise).toBe(true);
				expect(checkoutDirVerified).toBe(true);
				expect(pickedGoodId).toBeTruthy();
				expect(out.nominatedFindingId).toBe(pickedGoodId);
				// Detached checkouts cleaned up automatically in finally!
				expect(existsSync(mountedCheckoutPath)).toBe(false);
				// Confirm NO separate closeout judge agent was spawned
				const allAgents = store.list("agents", { runId: "run-evo-unified-pick" });
				expect(allAgents.some((a) => a.handle.includes("closeout-director") || a.handle.includes("tiebreak"))).toBe(false);
				const nom = store.get("findings", out.nominatedFindingId!)!;
				const nomFile = readFileSync(join(nom.submissions.at(-1)!.snapshotDir!, "impl.py"), "utf8");
				expect(nomFile).toContain("masked_min_tokens");
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("Unified Evolution Director can synthesize complementary fixes directly during wrap-up (and evo_nominate blocks unaccepted broken merges)", async () => {
		const runCase = async (breakMerge: boolean) => {
			const repo = initTempGitRepo({ "a.txt": "0\n", "b.txt": "0\n" });
			const runDir = mkdtempSync(join(tmpdir(), "onepiece-evo-dir-merge-"));
			const store = new MemoryStore();
			let directorTurns = 0;
			let refusedBrokenNomination = false;

			const driver: WorkerDriver = {
				id: "evo-dir-merge-driver",
				kind: "pi-in-process",
				capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
				async healthCheck() {
					return { ok: true, driverId: "evo-dir-merge-driver", kind: "pi-in-process" };
				},
				async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
					const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
					return {
						driverId: "evo-dir-merge-driver",
						async runTurn(prompt, opts) {
							const handle = store.get("agents", spec.agentId)?.handle ?? "";
							const ctx = {
								runId: spec.runId,
								agentId: spec.agentId,
								role: spec.role,
								workspace: spec.workspace,
								signal: opts?.signal ?? new AbortController().signal,
							};

							if (handle === "evolution-director") {
								directorTurns += 1;
								if (directorTurns === 1) {
									await byName.get("evo_launch_family")!.execute(
										{ name: "FixA", hypothesis: "Fix A", niche_tag: "fix-a", seed_prompt: "FIX_A" },
										ctx,
									);
									await byName.get("evo_launch_family")!.execute(
										{ name: "FixB", hypothesis: "Fix B", niche_tag: "fix-b", seed_prompt: "FIX_B" },
										ctx,
									);
									await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
									return { status: "completed", finalText: "done explore", usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } };
								}
								// Wrap-up turn: Director synthesizes complementary fixes directly in its worktree!
								if (breakMerge) {
									writeFileSync(join(spec.workspace, "a.txt"), "BROKEN\n");
									writeFileSync(join(spec.workspace, "b.txt"), "BROKEN\n");
								} else {
									writeFileSync(join(spec.workspace, "a.txt"), "1\n");
									writeFileSync(join(spec.workspace, "b.txt"), "1\n");
								}
								const rep = await byName.get("report_finding")!.execute(
									{ claim: "Director synthesized merge", summary: "Merged A + B", level: "empirical" },
									ctx,
								);
								const mergedId = (rep.data as any)?.findingId as string;
								const nomRes = await byName.get("evo_nominate")!.execute(
									{ finding_id: mergedId, rationale: "Combined complementary fixes" },
									ctx,
								);
								if (nomRes.isError) refusedBrokenNomination = true;
								return { status: "completed", finalText: "wrap-up complete", usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 } };
							}

							if (prompt.includes("FIX_A")) {
								writeFileSync(join(spec.workspace, "a.txt"), "1\n");
								await byName.get("report_finding")!.execute({ claim: "Fixed A", summary: "Fixed a.txt", level: "empirical" }, ctx);
								return { status: "completed", finalText: "fixed A", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
							}
							if (prompt.includes("FIX_B")) {
								writeFileSync(join(spec.workspace, "b.txt"), "1\n");
								await byName.get("report_finding")!.execute({ claim: "Fixed B", summary: "Fixed b.txt", level: "empirical" }, ctx);
								return { status: "completed", finalText: "fixed B", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } };
							}
							return { status: "completed", finalText: "noop", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
						},
						async close() {},
					};
				},
			};

			try {
				const router = new DriverQuotaRouter({
					drivers: [{ driver, config: { id: "evo-dir-merge-driver", kind: "pi-in-process", maxConcurrent: 4 } }],
					roles: { default: ["evo-dir-merge-driver"] },
				});
				const os = await SwarmOS.create({
					runId: `run-evo-dir-merge-${breakMerge ? "rollback" : "pass"}`,
					runDir,
					workspace: repo,
					topology: "evolution",
					goal: { title: "Fix both a.txt and b.txt", text: "Set both a.txt and b.txt to 1" },
					verifier: {
						name: "ab-verifier",
						version: "1.0.0",
						scopes: ["deliverable"],
						defaultScope: "deliverable",
						async check({ workspace }) {
							const a = readFileSync(join(workspace, "a.txt"), "utf8").trim();
							const b = readFileSync(join(workspace, "b.txt"), "utf8").trim();
							if (a === "BROKEN" || b === "BROKEN") return { status: "failed", score: 0, message: "broken" };
							const score = (a === "1" ? 0.5 : 0) + (b === "1" ? 0.5 : 0);
							return { status: score >= 0.5 ? "passed" : "failed", score, message: `score=${score}` };
						},
					},
					store,
					router,
				});

				try {
					const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
					const nom = store.get("findings", out.nominatedFindingId!)!;
					const snapDir = nom.submissions.at(-1)!.snapshotDir!;
					return {
						refusedBrokenNomination,
						score: nom.score,
						a: readFileSync(join(snapDir, "a.txt"), "utf8").trim(),
						b: readFileSync(join(snapDir, "b.txt"), "utf8").trim(),
					};
				} finally {
					await os.dispose();
				}
			} finally {
				rmSync(repo, { recursive: true, force: true });
				rmSync(runDir, { recursive: true, force: true });
			}
		};

		// Happy path: Director merges A + B cleanly -> score 1.0 nominated!
		const merged = await runCase(false);
		expect(merged.score).toBe(1);
		expect(merged.a).toBe("1");
		expect(merged.b).toBe("1");

		// Rollback path: broken unaccepted merge is refused by evo_nominate -> incumbent (0.5) preserved!
		const rolledBack = await runCase(true);
		expect(rolledBack.refusedBrokenNomination).toBe(true);
		expect(rolledBack.score).toBe(0.5);
	});

	it("does NOT cancel active workers when Root Director exits interrupted while exploration budget remains", async () => {
		const repo = initTempGitRepo({ "score.txt": "0\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-dir-interrupt-"));
		const store = new MemoryStore();
		let slowWorkerFinished = false;

		const driver: WorkerDriver = {
			id: "dir-int-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "dir-int-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "dir-int-driver",
					async runTurn(prompt, opts) {
						const handle = store.get("agents", spec.agentId)?.handle ?? "";
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};
						if (handle === "evolution-director") {
							await byName.get("evo_launch_family")!.execute(
								{ name: "Fast", hypothesis: "Fast", niche_tag: "fast", seed_prompt: "FAST_10" },
								ctx,
							);
							await byName.get("evo_launch_family")!.execute(
								{ name: "BetterSlow", hypothesis: "Slow better", niche_tag: "slow", seed_prompt: "SLOW_99" },
								ctx,
							);
							await byName.get("evo_await")!.execute({ mode: "any" }, ctx);
							// Simulate Director unexpectedly interrupted while exploration budget is still live!
							return { status: "interrupted", finalText: "interrupted" };
						}
						if (prompt.includes("FAST_10")) {
							writeFileSync(join(spec.workspace, "score.txt"), "10\n");
							await byName.get("report_finding")!.execute({ claim: "10", summary: "10", level: "empirical" }, ctx);
							return { status: "completed", finalText: "10" };
						}
						if (prompt.includes("SLOW_99")) {
							await delay(150);
							if (opts?.signal?.aborted) return { status: "interrupted", finalText: "" };
							writeFileSync(join(spec.workspace, "score.txt"), "99\n");
							await byName.get("report_finding")!.execute({ claim: "99", summary: "99", level: "empirical" }, ctx);
							slowWorkerFinished = true;
							return { status: "completed", finalText: "99" };
						}
						return { status: "completed", finalText: "ok" };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "dir-int-driver", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["dir-int-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-dir-interrupt",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "No premature straggler cancel", text: "Maximize score.txt" },
				verifier: {
					name: "num",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const v = Number(readFileSync(join(workspace, "score.txt"), "utf8").trim()) || 0;
						return { status: v >= 10 ? "passed" : "failed", score: v, message: `v=${v}` };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
				expect(slowWorkerFinished).toBe(true);
				expect(store.get("findings", out.nominatedFindingId!)?.score).toBe(99);
				const phases = store.events("run-dir-interrupt", { types: ["phase.changed"] });
				expect(phases.some((e) => e.data.to === "evolution-straggler-cancel")).toBe(false);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("launches eager baseline seed immediately in parallel with Root Evolution Director (0ms cold-start tax)", async () => {
		const repo = initTempGitRepo({ "out.txt": "0\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-eager-seed-run-"));
		const store = new MemoryStore();
		let directorStartedAt = 0;
		let directorDelayFinishedAt = 0;
		let baselineStartedAt = 0;

		const driver: WorkerDriver = {
			id: "eager-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: true, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "eager-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "eager-driver",
					async runTurn(_prompt, opts) {
						const handle = store.get("agents", spec.agentId)?.handle ?? "";
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};
						if (handle === "evolution-director") {
							directorStartedAt = Date.now();
							await delay(400);
							directorDelayFinishedAt = Date.now();
							await byName.get("evo_await")!.execute({ mode: "any" }, ctx);
							return { status: "completed", finalText: "collected baseline", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
						}
						if (handle === "seed-baseline-0") {
							baselineStartedAt = Date.now();
							writeFileSync(join(spec.workspace, "out.txt"), "42\n");
							await byName.get("report_finding")!.execute({ claim: "Eager baseline 42", summary: "Baseline", level: "exact_check" }, ctx);
							return { status: "completed", finalText: "baseline done", usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } };
						}
						return { status: "completed", finalText: "ok" };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "eager-driver", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["eager-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-eager-seed",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "Eager seed test", text: "Write 42 to out.txt" },
				verifier: {
					name: "num",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const v = Number(readFileSync(join(workspace, "out.txt"), "utf8").trim()) || 0;
						return { status: v >= 42 ? "passed" : "failed", score: v, message: `v=${v}` };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false }));
				expect(baselineStartedAt).toBeGreaterThan(0);
				expect(directorStartedAt).toBeGreaterThan(0);
				expect(directorDelayFinishedAt).toBeGreaterThan(directorStartedAt);
				// Strictly proves baseline started in parallel while Director's first turn was still running.
				expect(baselineStartedAt).toBeLessThan(directorDelayFinishedAt);
				expect(out.nominatedFindingId).toBeTruthy();
				expect(store.get("findings", out.nominatedFindingId!)?.score).toBe(42);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("delivers cross-CLI Board DMs/@mentions via tool-response piggyback (supportsSteer=false) and immediately wakes parked Directors for two-way Q&A + steer_or_cancel_agent", async () => {
		const repo = initTempGitRepo({ "ans.txt": "init\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-dm-qa-"));
		const store = new MemoryStore();
		let directorWokeEarly = false;
		let workerReceivedPiggybackedReply = false;
		let workerReceivedSteerPiggyback = false;
		let inspectSawRunningChild = false;

		// Simulate a CLI driver WITHOUT native steer (like Grok / Gemini ACP!)
		const cliLikeDriver: WorkerDriver = {
			id: "no-native-steer-cli",
			kind: "grok-acp",
			capabilities: { supportsSteer: false, supportsResume: true, supportsOutputSchema: false, supportsMcpHttp: true },
			async healthCheck() {
				return { ok: true, driverId: "no-native-steer-cli", kind: "grok-acp" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "no-native-steer-cli",
					async runTurn(_prompt, opts) {
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};
						if (spec.role === "planner") {
							// Verify always-wired parent controls & Swarm Reddit tools exist on Evolution Director!
							expect(byName.has("await_agents")).toBe(true);
							expect(byName.has("steer_or_cancel_agent")).toBe(true);
							expect(byName.has("inspect_children")).toBe(true);
							expect(byName.has("swarm_users")).toBe(true);
							expect(byName.has("dm_send")).toBe(true);
							expect(byName.has("dm_inbox")).toBe(true);
							expect(byName.has("board_react")).toBe(true);

							await byName.get("evo_launch_family")!.execute(
								{ name: "QAWorker", hypothesis: "Ask director mid-flight", niche_tag: "qa", seed_prompt: "ASK_DIRECTOR" },
								ctx,
							);
							// First evo_await MUST wake early the instant the child sends its private DM!
							const wake = await byName.get("evo_await")!.execute({ mode: "any" }, ctx);
							const wakeData = wake.data as { wokeByMessages?: boolean; messages?: Array<{ kind?: string; id: string; from: string }> } | undefined;
							directorWokeEarly = Boolean(wakeData?.wokeByMessages && wake.text.includes("Should we use mode=STRICT?"));
							const questionDmId = wakeData?.messages?.[0]?.id;
							const childId = wakeData?.messages?.[0]?.from;

							// Lazily inspect running child while it's still active!
							const snap = await byName.get("inspect_children")!.execute({ include_finished: false }, ctx);
							inspectSawRunningChild = snap.text.includes("status=running") && snap.text.includes("chan=#");

							// Reply privately via dm_send AND steer via steer_or_cancel_agent!
							if (questionDmId) {
								await byName.get("dm_send")!.execute(
									{ reply_to: questionDmId, text: "YES_STRICT_MODE" },
									ctx,
								);
							}
							if (childId) {
								await byName.get("steer_or_cancel_agent")!.execute(
									{ agent_id: childId, action: "steer", message: "ALSO_ADD_HEADER" },
									ctx,
								);
							}

							// Resume awaiting worker completion
							await byName.get("evo_await")!.execute({ mode: "all" }, ctx);
							return { status: "completed", finalText: "Two-way Q&A completed", usage: { totalTokens: 80 } };
						}

						// Leaf worker: wait briefly so Director parks in evo_await, then DM Director via dm_send!
						await delay(60);
						await byName.get("dm_send")!.execute(
							{ to: "evolution-director", text: "Should we use mode=STRICT?" },
							ctx,
						);
						// Give Director a moment to wake, reply, and steer, then invoke ANY MCP tool (`board_search`)
						// and confirm BOTH messages piggyback cleanly onto the tool response without breaking KV cache!
						for (let attempt = 0; attempt < 20; attempt++) {
							await delay(40);
							const res = await byName.get("board_search")!.execute({ k: 1 }, ctx);
							if (res.text.includes("YES_STRICT_MODE")) workerReceivedPiggybackedReply = true;
							if (res.text.includes("ALSO_ADD_HEADER")) workerReceivedSteerPiggyback = true;
							if (workerReceivedPiggybackedReply && workerReceivedSteerPiggyback) break;
						}
						writeFileSync(
							join(spec.workspace, "ans.txt"),
							`${workerReceivedPiggybackedReply ? "STRICT" : "NO"}+${workerReceivedSteerPiggyback ? "HEADER" : "NO"}\n`,
						);
						await byName.get("report_finding")!.execute(
							{ claim: "Applied director Q&A and steer", summary: "Strict + header", level: "exact_check", score: 1.0 },
							ctx,
						);
						return { status: "completed", finalText: "worker applied reply + steer", usage: { totalTokens: 60 } };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver: cliLikeDriver, config: { id: "no-native-steer-cli", kind: "grok-acp", maxConcurrent: 4 } }],
				roles: { default: ["no-native-steer-cli"] },
			});
			const os = await SwarmOS.create({
				runId: "run-dm-qa",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "Two-way Q&A", text: "Coordinate via Board DM piggyback" },
				verifier: {
					name: "ans-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const ok = readFileSync(join(workspace, "ans.txt"), "utf8").trim() === "STRICT+HEADER";
						return { status: ok ? "passed" : "failed", score: ok ? 1 : 0, message: ok ? "ok" : "missing" };
					},
				},
				store,
				router,
			});

			try {
				const out = await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
				expect(directorWokeEarly).toBe(true);
				expect(inspectSawRunningChild).toBe(true);
				expect(workerReceivedPiggybackedReply).toBe(true);
				expect(workerReceivedSteerPiggyback).toBe(true);
				expect(out.nominatedFindingId).toBeTruthy();
				expect(store.get("findings", out.nominatedFindingId!)?.score).toBe(1.0);
				const dmDelivered = store.events("run-dm-qa", { types: ["dm.delivered"] });
				expect(dmDelivered.some((e) => e.data.via === "await_wakeup")).toBe(true);
				expect(dmDelivered.some((e) => e.data.via === "mcp_piggyback")).toBe(true);
				const steers = store.events("run-dm-qa", { types: ["agent.steered"] });
				expect(steers.some((e) => String(e.data.body).includes("ALSO_ADD_HEADER"))).toBe(true);
				// Verify strict separation: 0 DMs or steer posts in `posts`; exactly 2 private DMs in `dms`!
				const allBoardPosts = store.list("posts", { runId: "run-dm-qa" });
				expect(allBoardPosts.some((p) => p.isDm || p.channel === "dm" || p.topic.includes("steer"))).toBe(false);
				expect(store.list("dms", { runId: "run-dm-qa" })).toHaveLength(2);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("projects Evolution family milestones to readable #team-<slug> channels, keeps evo_transfer_insight deduped (1 post + N agent.steered events), and auto-confirms credited_post_ids", async () => {
		const repo = initTempGitRepo({ "kernel.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-reddit-evo-"));
		const store = new MemoryStore();
		let workerSawUsersDir = false;
		let famAId = "";
		let famBId = "";
		let famCId = "";
		let insightPostId = "";

		const driver: WorkerDriver = {
			id: "evo-reddit-spy",
			kind: "grok-acp",
			capabilities: { supportsSteer: false, supportsResume: true, supportsOutputSchema: false, supportsMcpHttp: true },
			async healthCheck() {
				return { ok: true, driverId: "evo-reddit-spy", kind: "grok-acp" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
				return {
					driverId: "evo-reddit-spy",
					async runTurn(prompt, opts) {
						const ctx = {
							runId: spec.runId,
							agentId: spec.agentId,
							role: spec.role,
							workspace: spec.workspace,
							signal: opts?.signal ?? new AbortController().signal,
						};
						if (spec.role === "planner") {
							const fA = (await byName.get("evo_launch_family")!.execute(
								{ name: "alu-valu-hybrid", hypothesis: "Dual-issue ALU+VALU", niche_tag: "alu", seed_prompt: "RUN_A" },
								ctx,
							)) as { data?: { familyId: string } };
							const fB = (await byName.get("evo_launch_family")!.execute(
								{ name: "vector-unroll", hypothesis: "Unroll vector loads", niche_tag: "vec", seed_prompt: "RUN_B" },
								ctx,
							)) as { data?: { familyId: string } };
							const fC = (await byName.get("evo_launch_family")!.execute(
								{ name: "scalar-baseline", hypothesis: "Scalar baseline", niche_tag: "scalar", seed_prompt: "RUN_C" },
								ctx,
							)) as { data?: { familyId: string } };
							famAId = fA.data!.familyId;
							famBId = fB.data!.familyId;
							famCId = fC.data!.familyId;

							// Wait briefly so all 3 workers are live, then broadcast 1 cross-family insight to "all"!
							await delay(50);
							const xfer = (await byName.get("evo_transfer_insight")!.execute(
								{
									from_family_id: famAId,
									to_family_id_or_all: "all",
									summary: "Align bundle boundaries to 64B to cut 120 stall cycles.",
								},
								ctx,
							)) as { data?: { postId: string; steered: number } };
							insightPostId = xfer.data!.postId;
							expect(xfer.data?.steered).toBe(2);

							await byName.get("evo_await")!.execute({ mode: "all" }, ctx);

							// Prune scalar-baseline with lessons -> team post-mortem + #swarm crosspost!
							await byName.get("evo_stop_family")!.execute(
								{
									family_id: famCId,
									reason: "Stagnated below vector approaches",
									transfer_summary: "Pure scalar hits ALU ceiling early; always bundle VALU.",
								},
								ctx,
							);
							return { status: "completed", finalText: "Evolution Reddit test done", usage: { totalTokens: 60 } };
						}

						if (prompt.includes("RUN_A")) {
							await delay(100);
							const roster = await byName.get("swarm_users")!.execute({}, ctx);
							workerSawUsersDir = roster.text.includes("alu-valu-hybrid") && roster.text.includes("@evolution-director");
							writeFileSync(join(spec.workspace, "kernel.txt"), "alu-hybrid-v1\n");
							await byName.get("report_finding")!.execute(
								{ claim: "ALU+VALU dual issue", summary: "Cut cycles to 1400", level: "exact_check", score: 0.9 },
								ctx,
							);
							return { status: "completed", finalText: "A done", usage: { totalTokens: 40 } };
						}

						if (prompt.includes("RUN_B")) {
							await delay(120);
							// Pull #swarm insight post and credit it in report_finding!
							const search = await byName.get("board_search")!.execute({ channel: "swarm", query: "64B" }, ctx);
							const pidMatch = /\[(post-[a-z0-9-]+)\]/.exec(search.text);
							writeFileSync(join(spec.workspace, "kernel.txt"), "vector-unroll-v1\n");
							await byName.get("report_finding")!.execute(
								{
									claim: "Vector unroll + 64B alignment",
									summary: "Applied 64B insight",
									level: "exact_check",
									score: 0.95,
									...(pidMatch ? { credited_post_ids: [pidMatch[1]!] } : {}),
								},
								ctx,
							);
							return { status: "completed", finalText: "B done", usage: { totalTokens: 40 } };
						}

						// RUN_C exits without edits -> triggers dead_end negative memory post in its team channel
						await delay(100);
						return { status: "completed", finalText: "Scalar failed to improve", usage: { totalTokens: 30 } };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "evo-reddit-spy", kind: "grok-acp", maxConcurrent: 6 } }],
				roles: { default: ["evo-reddit-spy"] },
			});
			const os = await SwarmOS.create({
				runId: "run-reddit-evo",
				runDir,
				workspace: repo,
				topology: "evolution",
				goal: { title: "Swarm Reddit Evolution", text: "Verify milestones, zero steer DMs, readable names, and credited confirms" },
				verifier: {
					name: "kernel-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const txt = readFileSync(join(workspace, "kernel.txt"), "utf8").trim();
						if (txt === "vector-unroll-v1") return { status: "passed", score: 0.95, message: "ok" };
						if (txt === "alu-hybrid-v1") return { status: "passed", score: 0.9, message: "ok" };
						return { status: "failed", score: 0, message: "unchanged" };
					},
				},
				store,
				router,
			});

			try {
				await os.execute(evolutionTopology({ controlMode: "eval", estimateBounds: false, eagerBaselineSeed: false }));
				expect(workerSawUsersDir).toBe(true);

				const posts = store.list("posts", { runId: "run-reddit-evo" });
				const dms = store.list("dms", { runId: "run-reddit-evo" });

				// 1. ZERO DMs created by evo_transfer_insight; ZERO steer posts in `posts`!
				expect(dms).toHaveLength(0);
				expect(posts.some((p) => p.isDm || p.channel === "dm" || p.topic.includes("steer"))).toBe(false);

				// 2. Single canonical insight post with human-readable family name (no raw fam-... ID in summary/body)
				const insightPost = store.get("posts", insightPostId)!;
				expect(insightPost.channel).toBe("swarm");
				expect(insightPost.kind).toBe("discovery");
				expect(insightPost.summary).toContain("alu-valu-hybrid");
				expect(insightPost.summary).not.toContain(famAId);
				expect(insightPost.labels?.["os:from_family"]).toBe(famAId);
				// Auto-confirmed by Worker B via report_finding(credited_post_ids=[insightPostId])!
				expect(insightPost.reactions?.confirm?.length).toBe(1);

				// 3. Exactly 2 agent.steered events + 2 board.delivered receipts attached to that single insight post!
				const steers = store.events("run-reddit-evo", { types: ["agent.steered"] });
				expect(steers.filter((e) => e.data.sourcePostId === insightPostId)).toHaveLength(2);
				const delivered = store.events("run-reddit-evo", { types: ["board.delivered"] });
				expect(delivered.filter((e) => e.data.postId === insightPostId)).toHaveLength(2);

				// 4. All 3 family #team-<slug> channels are populated with accurate subtreeIds & flairs!
				const famAPosts = posts.filter((p) => p.subtreeId === famAId && p.channel?.startsWith("team-alu-valu-hybrid-"));
				const famBPosts = posts.filter((p) => p.subtreeId === famBId && p.channel?.startsWith("team-vector-unroll-"));
				const famCPosts = posts.filter((p) => p.subtreeId === famCId && p.channel?.startsWith("team-scalar-baseline-"));
				expect(famAPosts.some((p) => p.kind === "hypothesis" && p.topic === "family-charter")).toBe(true);
				expect(famAPosts.some((p) => p.kind === "discovery" && p.labels?.["os:verified"] === "true")).toBe(true);
				expect(famBPosts.some((p) => p.kind === "discovery" && p.labels?.["os:verified"] === "true")).toBe(true);
				expect(famCPosts.some((p) => p.kind === "dead_end" && p.topic === "family-pruned")).toBe(true);

				// 5. Prune lessons crossposted to #swarm quoting the team post-mortem, using readable family name
				const lessons = posts.find((p) => p.channel === "swarm" && p.topic === "family-lessons");
				expect(lessons).toBeDefined();
				expect(lessons?.summary).toContain("scalar-baseline");
				expect(lessons?.summary).not.toContain(famCId);
				expect(lessons?.quotedPostId).toBeTruthy();
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("IntegrationPipeline conflict resolution runs under closeoutSignal even after workAbort fires", async () => {
		const repo = initTempGitRepo({ "shared.txt": "base\n" });
		const runDir = mkdtempSync(join(tmpdir(), "onepiece-integ-closeout-"));
		const store = new MemoryStore();
		let resolverRanAfterWorkAbort = false;

		const driver: WorkerDriver = {
			id: "integ-driver",
			kind: "pi-in-process",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: false, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true, driverId: "integ-driver", kind: "pi-in-process" };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				return {
					driverId: "integ-driver",
					async runTurn() {
						if (spec.role === "integrator") {
							resolverRanAfterWorkAbort = true;
							writeFileSync(join(spec.workspace, "shared.txt"), "A+B\n");
							return { status: "completed", finalText: "resolved conflict", usage: { totalTokens: 40 } };
						}
						return { status: "completed", finalText: "worker", usage: { totalTokens: 10 } };
					},
					async close() {},
				};
			},
		};

		try {
			const router = new DriverQuotaRouter({
				drivers: [{ driver, config: { id: "integ-driver", kind: "pi-in-process", maxConcurrent: 4 } }],
				roles: { default: ["integ-driver"] },
			});
			const os = await SwarmOS.create({
				runId: "run-integ-closeout",
				runDir,
				workspace: repo,
				topology: "custom",
				goal: { title: "Closeout conflict resolution", text: "Merge A and B" },
				budget: { tokens: 10 },
				closeoutGraceMs: 15_000,
				verifier: {
					name: "ab-check",
					version: "1.0.0",
					scopes: ["deliverable"],
					defaultScope: "deliverable",
					async check({ workspace }) {
						const ok = readFileSync(join(workspace, "shared.txt"), "utf8").trim() === "A+B";
						return { status: ok ? "passed" : "failed", score: ok ? 1 : 0, message: ok ? "ok" : "nope" };
					},
				},
				store,
				router,
			});

			const plugin: TopologyPlugin = {
				name: "custom",
				description: "conflict during closeout",
				async run(api, { signal, closeoutSignal }) {
					const w1 = await api.spawnWorker({ role: "worker", handle: "w1" });
					writeFileSync(join(w1.workspace, "shared.txt"), "A\n");
					api.worktrees.commitWip(w1.workspace, "branch A");
					await w1.close();

					const w2 = await api.spawnWorker({ role: "worker", handle: "w2" });
					writeFileSync(join(w2.workspace, "shared.txt"), "B\n");
					api.worktrees.commitWip(w2.workspace, "branch B");
					// Trigger token budget abort -> workAbort fires BEFORE assembleBranches!
					await w2.runTurn("burn 10 tokens");
					await w2.close();

					expect(signal.aborted).toBe(true);
					const assembled = await api.integration!.assembleBranches({
						branches: [
							{ handle: "w1", branch: w1.branch!, agentId: w1.agent.id },
							{ handle: "w2", branch: w2.branch!, agentId: w2.agent.id },
						],
						goal: "Merge A and B",
						actorName: "test-trunk",
						cachePrefix: "test-integ",
						enableConflictResolution: true,
						enableSemanticRepair: false,
						signal,
						closeoutSignal,
					});
					expect(assembled.resolvedConflicts).toBe(1);
					expect(assembled.trunkAccepted).toBe(true);
					return { status: "done", summary: "merged in closeout" };
				},
			};

			try {
				const out = await os.execute(plugin);
				expect(resolverRanAfterWorkAbort).toBe(true);
				expect(out.nominatedFindingId).toBeTruthy();
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(repo, { recursive: true, force: true });
			rmSync(runDir, { recursive: true, force: true });
		}
	});

	it("TriggerEngine catches mid-turn identical tool-call loops while ignoring legitimate evo_await polling", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const stalled: Array<{ agentId: string; reason: string }> = [];
		const triggers = new TriggerEngine({
			runId: "r-loop",
			bus,
			maxRepeatedToolCalls: 4,
			isInCloseoutReserve: () => false,
			onStall: (agentId, reason) => stalled.push({ agentId, reason }),
		});
		triggers.start();
		try {
			// Legitimate evo_await polling repeated 10 times must NOT trigger a stall
			for (let i = 0; i < 10; i++) {
				bus.emit("r-loop", "driver.tool_call", { tool: "Run mcp_swarm_evo_await", argsPreview: '{"mode":"any"}' }, "dir-1");
			}
			expect(stalled).toHaveLength(0);

			// Repeating an identical non-polling search/bash call 4 times in a row MUST trigger mid-turn stall
			for (let i = 0; i < 4; i++) {
				bus.emit("r-loop", "driver.tool_call", { tool: "search_tool", argsPreview: '{"query":"report_finding"}' }, "worker-1");
			}
			expect(stalled).toHaveLength(1);
			expect(stalled[0]!.agentId).toBe("worker-1");
			expect(stalled[0]!.reason).toContain("search_tool");
		} finally {
			triggers.stop();
		}
	});
});
