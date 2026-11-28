import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runTaskCalibration } from "../src/calibration.ts";
import { coupledReactorDiscoveryTask } from "../src/tasks/coupled-reactor-discovery/index.ts";
import { jepsenRaftConsensusTask } from "../src/tasks/jepsen-raft-consensus/index.ts";
import { miniOptPackTask } from "../src/tasks/mini-opt-pack/index.ts";
import { proofInvariantForgeTask } from "../src/tasks/proof-invariant-forge/index.ts";
import { getEvalTask } from "../src/tasks/registry.ts";
import { parseHarborTaskToml } from "../src/tasks/terminal-bench/index.ts";
import { triageNeedleMeshTask } from "../src/tasks/triage-needle-mesh/index.ts";
import { vliwKernelOptTask } from "../src/tasks/vliw-kernel-opt/index.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("RSI-17 Hard-Mode Escalations & New Frontier Benchmarks", () => {
	it("calibrates all 3 hard-mode escalations (mini-opt-pack n=36, vliw-kernel-opt 12-vreg deep, triage-needle-mesh epoch revocations)", async () => {
		const packHard = await runTaskCalibration(miniOptPackTask, {
			seed: 3,
			repoRoot,
			taskOptions: { difficulty: "hard" },
		});
		expect(packHard.passed, JSON.stringify(packHard.checks)).toBe(true);

		const vliwHard = await runTaskCalibration(vliwKernelOptTask, {
			seed: 3,
			repoRoot,
			taskOptions: { difficulty: "hard" },
		});
		expect(vliwHard.passed, JSON.stringify(vliwHard.checks)).toBe(true);

		const triageHard = await runTaskCalibration(triageNeedleMeshTask, {
			seed: 3,
			n: 4,
			repoRoot,
			taskOptions: { difficulty: "hard" },
		});
		expect(triageHard.passed, JSON.stringify(triageHard.checks)).toBe(true);
	}, 60_000);

	it("calibrates all 3 brand-new zero-Docker frontier benchmarks (coupled-reactor-discovery, jepsen-raft-consensus, proof-invariant-forge)", async () => {
		const reactor = await runTaskCalibration(coupledReactorDiscoveryTask, { seed: 5, n: 4, repoRoot });
		expect(reactor.passed, JSON.stringify(reactor.checks)).toBe(true);

		const raft = await runTaskCalibration(jepsenRaftConsensusTask, { seed: 5, n: 4, repoRoot });
		expect(raft.passed, JSON.stringify(raft.checks)).toBe(true);
		expect(raft.checks.some((c) => c.name === "semantic_interference_caught" && c.passed)).toBe(true);

		const proof = await runTaskCalibration(proofInvariantForgeTask, { seed: 5, n: 2, repoRoot });
		expect(proof.passed, JSON.stringify(proof.checks)).toBe(true);
	}, 60_000);

	it("registers terminal-bench in EXTERNAL_EVAL_TASKS and parses Harbor 2.0 task.toml accurately", () => {
		const tb = getEvalTask("terminal-bench");
		expect(tb.requiresDocker).toBe(true);
		const parsed = parseHarborTaskToml(
			`
schema_version = "2.0"
artifacts = ["/app/app/"]

[task]
name = "terminal-bench/session-window-debug"

[verifier]
timeout_sec = 300.0
environment_mode = "separate"

[verifier.environment]
cpus = 2
memory_mb = 4096
docker_image = "harborframework/terminal-bench:verifier-img"

[environment]
docker_image = "harborframework/terminal-bench:env-img"
`,
			"/tmp/fake-harbor-task",
		);
		expect(parsed.taskName).toBe("terminal-bench/session-window-debug");
		expect(parsed.artifacts).toEqual(["/app/app/"]);
		expect(parsed.environmentImage).toBe("harborframework/terminal-bench:env-img");
		expect(parsed.verifierImage).toBe("harborframework/terminal-bench:verifier-img");
		expect(parsed.verifierTimeoutSec).toBe(300);
		expect(parsed.verifierMemory).toBe("4096m");
	});

	it("parses latest continuous Terminal-Bench multi-line artifacts and Dockerfile-built separate verifiers (RSI-18)", () => {
		const dir = mkdtempSync(join(tmpdir(), "tb-latest-toml-"));
		try {
			mkdirSync(join(dir, "environment"), { recursive: true });
			mkdirSync(join(dir, "tests"), { recursive: true });
			writeFileSync(join(dir, "environment", "Dockerfile"), "FROM python:3.12-slim\nWORKDIR /app\n", "utf8");
			writeFileSync(join(dir, "tests", "Dockerfile"), "FROM python:3.12-slim\nWORKDIR /tests\n", "utf8");
			writeFileSync(join(dir, "instruction.md"), "Solve the latest TB task.\n", "utf8");
			const toml = [
				'schema_version = "1.2"',
				"artifacts = [",
				'  "/app/src/",',
				'  "/app/cracker.py",',
				'  { source = "/tmp/sidecar.tgz", service = "sidecar" },',
				"]",
				"[task]",
				'name = "terminal-bench/sample-latest"',
				"[verifier]",
				'environment_mode = "separate"',
				"timeout_sec = 600.0",
			].join("\n");
			const parsed = parseHarborTaskToml(toml, dir);
			expect(parsed.artifacts).toEqual(["/app/src/", "/app/cracker.py"]);
			expect(parsed.environmentMode).toBe("separate");
			expect(parsed.buildEnvironmentFromDockerfile).toBe(true);
			expect(parsed.buildVerifierFromDockerfile).toBe(true);
			expect(parsed.environmentImage).toMatch(/^onepiece-tb:terminal-bench-sample-latest-env-/);
			expect(parsed.verifierImage).toMatch(/^onepiece-tb:terminal-bench-sample-latest-ver-/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
