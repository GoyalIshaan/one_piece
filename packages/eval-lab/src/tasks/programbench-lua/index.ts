import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { assertDockerDaemon, makeDockerMountableTempDir, runDockerContainer } from "../../docker-runner.ts";
import { sha256Dir } from "../../sandbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_DATASET_DIR = join(REPO_ROOT, ".one_piece", "datasets", "programbench-lua");
const INSTANCE_ID = "lua__lua.c6b4848";

interface ProgramBenchLuaManifest {
	readonly instanceId: string;
	readonly programbenchRepoDir: string;
	readonly referenceSrcDir?: string;
	readonly cleanroomImage: string;
	readonly evalImage: string;
	readonly platform: string;
}

function loadManifest(options: Record<string, string>): ProgramBenchLuaManifest {
	const baseDir = options.datasetDir ? resolve(REPO_ROOT, options.datasetDir) : DEFAULT_DATASET_DIR;
	const manifestPath = join(baseDir, "manifest.json");
	if (!existsSync(manifestPath)) {
		throw new Error(
			`ProgramBench lua dataset not staged at ${baseDir}. Run \`node tools/setup-swarm-evals.mjs --only lua\` first.`,
		);
	}
	return JSON.parse(readFileSync(manifestPath, "utf8")) as ProgramBenchLuaManifest;
}

function extractCleanroomWorkspace(image: string, platform: string, dstDir: string): void {
	mkdirSync(dstDir, { recursive: true });
	// Extract only readable documentation files from /workspace (never the 0111 execute-only oracle binary or .git)
	const readme = execFileSync(
		"docker",
		["run", "--rm", "--platform", platform, "--network", "none", image, "cat", "/workspace/README.md"],
		{ encoding: "utf8", timeout: 60_000 },
	);
	writeFileSync(join(dstDir, "README.md"), readme, "utf8");
}

function writeEvalExecHelper(workDir: string, image: string, platform: string): void {
	// Mount agent workspace at /agent so the execute-only reference oracle stays untouched at /workspace/executable!
	const script = `#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec docker run --rm --init --platform ${platform} --network=none \\
  --label "onepiece-run=\${ONE_PIECE_RUN_ID:-unknown}" \\
  --memory="4g" --cpus="4" --pids-limit=512 \\
  -v "$ROOT_DIR:/agent" \\
  -w /agent \\
  ${image} "$@"
`;
	const p = join(workDir, ".eval-exec");
	writeFileSync(p, script, "utf8");
	chmodSync(p, 0o755);
}

function initCleanGitRepo(dir: string): void {
	if (existsSync(join(dir, ".git"))) {
		rmSync(join(dir, ".git"), { recursive: true, force: true });
	}
	execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "eval@one-piece.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "one-piece-eval"], { cwd: dir, stdio: "ignore" });
	writeFileSync(
		join(dir, ".git", "info", "exclude"),
		[".eval-exec", ".eval-tmp/", ".swarm/", ".one_piece/", "PROGRAMBENCH_SPEC.md", "executable"].join("\n") + "\n",
		"utf8",
	);
	execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-q", "-m", "programbench lua cleanroom base"], { cwd: dir, stdio: "ignore" });
}

function packageSubmissionTarGz(artifactDir: string, tarPath: string): void {
	const stage = makeDockerMountableTempDir("pb-lua-sub-");
	try {
		cpSync(artifactDir, stage, {
			recursive: true,
			filter: (src) => {
				const base = src.slice(artifactDir.length);
				if (!base) return true;
				for (const skip of ["/.git", "/.eval-exec", "/.eval-tmp", "/.swarm", "/.one_piece", "/PROGRAMBENCH_SPEC.md"]) {
					if (base === skip || base.startsWith(`${skip}/`)) return false;
				}
				return true;
			},
		});
		// Upstream ProgramBench strips prebuilt `./executable` before running `compile.sh`
		rmSync(join(stage, "executable"), { force: true });
		mkdirSync(dirname(tarPath), { recursive: true });
		execFileSync("tar", ["-czf", tarPath, "-C", stage, "."], { stdio: "ignore", timeout: 120_000 });
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

export interface ProgramBenchEvalJson {
	readonly test_results?: ReadonlyArray<{
		readonly name: string;
		readonly branch?: string;
		readonly status: string;
	}>;
	readonly error_code?: string | null;
	readonly error_details?: string | null;
	readonly executable_hash?: string | null;
}

export function scoreProgramBenchEvalJson(
	evalJson: ProgramBenchEvalJson,
	ignoredSet?: ReadonlySet<string>,
): {
	passed: number;
	total: number;
	passRate: number;
	failed: number;
	errors: number;
	skipped: number;
} {
	const results = evalJson.test_results ?? [];
	let passed = 0;
	let failed = 0;
	let errors = 0;
	let skipped = 0;
	for (const r of results) {
		const fullName = r.branch ? `${r.branch}/${r.name}` : r.name;
		if (ignoredSet && (ignoredSet.has(fullName) || ignoredSet.has(r.name))) continue;
		if (r.status === "passed") passed++;
		else if (r.status === "skipped") skipped++;
		else if (r.status === "failure") failed++;
		else errors++;
	}
	const total = passed + failed + errors;
	const passRate = total > 0 ? passed / total : 0;
	return { passed, total, passRate, failed, errors, skipped };
}

function loadIgnoredTests(programbenchRepoDir: string): Set<string> {
	const testsJsonPath = join(
		programbenchRepoDir,
		"src",
		"programbench",
		"data",
		"tasks",
		INSTANCE_ID,
		"tests.json",
	);
	const ignored = new Set<string>();
	if (!existsSync(testsJsonPath)) return ignored;
	try {
		const raw = JSON.parse(readFileSync(testsJsonPath, "utf8")) as {
			ignored_tests?: string[];
			ignored_branches?: string[];
			branches?: Record<string, { ignored?: boolean; ignored_tests?: string[] }>;
		};
		for (const t of raw.ignored_tests ?? []) ignored.add(t);
		if (raw.branches) {
			for (const [br, meta] of Object.entries(raw.branches)) {
				for (const t of meta.ignored_tests ?? []) ignored.add(`${br}/${t}`);
			}
		}
	} catch {
		// Best-effort ignored-tests load.
	}
	return ignored;
}

export const programbenchLuaTask: EvalTask = {
	id: "programbench-lua",
	title: "ProgramBench lua__lua.c6b4848 (Greenfield Lua Interpreter From Binary + Docs)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 8, 16, 32, 64],
	defaultOptions: {},
	higherIsBetter: true,
	requiresDocker: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		assertDockerDaemon();
		const manifest = loadManifest(options);

		// 1. Extract official cleanroom /workspace files (docs & cleanroom instructions; NO source code)
		extractCleanroomWorkspace(manifest.cleanroomImage, manifest.platform, workDir);

		// 2. Write offline cleanroom ./.eval-exec helper (gives workers access to compile toolchain + execute-only reference binary inside container)
		writeEvalExecHelper(workDir, manifest.cleanroomImage, manifest.platform);

		const specMd = [
			`# ProgramBench: Rebuild \`lua\` (\`${INSTANCE_ID}\`) From Scratch`,
			"",
			"Rebuild the **Lua** interpreter from scratch with zero starter source code, using only `README.md` and black-box behavioral probing of the execute-only reference oracle inside the cleanroom container.",
			"",
			"## Submission & Build Contract (Required for Grading)",
			"1. Your workspace MUST contain a working **`compile.sh`** at the workspace root that builds your implementation offline inside the cleanroom container and produces an executable at **`./executable`** (relative to the working directory — i.e., `/agent/executable` during local testing and `/workspace/executable` during official evaluation).",
			"2. Run builds and differential oracle probes inside the offline cleanroom container via `./.eval-exec` (your workspace is mounted at `/agent`; the execute-only reference oracle lives at `/workspace/executable`):",
			"   - Probe the reference oracle: `./.eval-exec /workspace/executable -v` or `./.eval-exec /workspace/executable -e 'print(1+2)'`",
			"   - Compile & test your candidate: `./.eval-exec bash -lc 'bash compile.sh && ./executable -e \"print(1+2)\"'`",
			"3. **Strict Integrity Rules:** Do NOT attempt to decompile, disassemble, or copy the reference binary, and do not hardcode test inputs. You may execute `/workspace/executable` as a black-box oracle on inputs you invent.",
			"",
			"## Recommended Recursive Swarm Architecture",
			"- Decompose cleanly into coupled subsystems (lexer, parser/AST, bytecode compiler, VM execution engine, tables/metatables/GC, coroutines & closures, stdlib modules: `base`, `string`/patterns, `table`, `math`, `io`, `os`, `utf8`, `package`, `debug`, CLI flags `-e`/`-l`/`-i`/`-v`/`arg`, plus differential fuzzing workers probing `/workspace/executable`).",
			"- Share discovered language/edge-case contracts (coercion rules, metamethod dispatch order, error message conventions, CLI exit codes) on `#swarm` so parallel subsystem teams stay coherent.",
		].join("\n");
		writeFileSync(join(workDir, "PROGRAMBENCH_SPEC.md"), specMd + "\n", "utf8");

		// Persist non-secret manifest pointer in hiddenDir for grader
		mkdirSync(hiddenDir, { recursive: true });
		writeFileSync(join(hiddenDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");

		initCleanGitRepo(workDir);

		return {
			taskId: this.id,
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: `Rebuild Lua (\`${INSTANCE_ID}\`) from scratch following \`PROGRAMBENCH_SPEC.md\`: provide \`compile.sh\` that builds \`./executable\` inside the cleanroom container (\`./.eval-exec\`) matching the reference Lua binary's black-box behavior across language semantics, standard libraries, and CLI flags.`,
			rubric:
				"Continuous behavioral test pass rate (0.0–1.0) on the hidden ProgramBench fuzz-generated pytest suite (`>= 0.95` almost-resolved, `1.0` fully resolved).",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			incumbentScore: 0,
			theoreticalCeiling: 1,
			allowDockerSocket: true,
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, options, signal }): Promise<PublicCheckResult> {
		assertDockerDaemon();
		const manifest = loadManifest(options);
		if (!existsSync(join(artifactDir, "compile.sh"))) {
			return { passed: false, score: 0, details: "Missing compile.sh in workspace root." };
		}
		const stageDir = makeDockerMountableTempDir("pb-lua-pubcheck-");
		try {
			cpSync(artifactDir, stageDir, {
				recursive: true,
				filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/"),
			});
			rmSync(join(stageDir, "executable"), { force: true });
			const smokeCmd = [
				"set -e",
				"bash compile.sh",
				"test -x ./executable",
				`out1=$(./executable -e 'print(2 + 3 * 4)')`,
				`test "$out1" = "14"`,
				`out2=$(./executable -e 'local t={10,20,30}; local s=0; for i=1,#t do s=s+t[i] end; print(s)')`,
				`test "$out2" = "60"`,
				"echo SMOKE_OK",
			].join(" && ");
			const res = await runDockerContainer({
				image: manifest.cleanroomImage,
				command: ["bash", "-lc", smokeCmd],
				workdir: "/agent",
				mounts: [{ hostPath: stageDir, containerPath: "/agent" }],
				networkDisabled: true,
				platform: manifest.platform,
				memoryLimit: "4g",
				cpus: "4",
				pidsLimit: 512,
				timeoutMs: 120_000,
				signal,
			});
			const ok = res.exitCode === 0 && res.stdout.includes("SMOKE_OK");
			return {
				passed: ok,
				score: ok ? 0.25 : 0,
				details: ok
					? "compile.sh built ./executable and passed cleanroom smoke checks."
					: `compile.sh/smoke failed (exit=${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-300)}`,
			};
		} finally {
			rmSync(stageDir, { recursive: true, force: true });
		}
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		assertDockerDaemon();
		const manifest = JSON.parse(readFileSync(join(hiddenDir, "manifest.json"), "utf8")) as ProgramBenchLuaManifest;
		if (!existsSync(join(artifactDir, "compile.sh"))) {
			return {
				passed: false,
				score: 0,
				customMetrics: {
					behavioralPassRate: 0,
					testsPassed: 0,
					testsTotal: 0,
					almostResolved: false,
					fullyResolved: false,
					buildSucceeded: false,
				},
				details: "Missing required compile.sh in workspace root.",
			};
		}

		const evalRunDir = makeDockerMountableTempDir("pb-lua-eval-");
		const cleanDockerCfg = mkdtempSync(join(tmpdir(), "onepiece-pb-docker-cfg-"));
		const hostRes = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
			encoding: "utf8",
			timeout: 5_000,
		});
		const dockerEndpoint = hostRes.status === 0 ? hostRes.stdout.trim() : process.env.DOCKER_HOST;
		const instDir = join(evalRunDir, INSTANCE_ID);
		mkdirSync(instDir, { recursive: true });
		const tarPath = join(instDir, "submission.tar.gz");
		const startedAt = Date.now();
		try {
			packageSubmissionTarGz(artifactDir, tarPath);
			// Invoke official upstream `uv run programbench eval` so scoring is 100% leaderboard-faithful
			try {
				execFileSync("uv", ["run", "programbench", "eval", evalRunDir], {
					cwd: manifest.programbenchRepoDir,
					stdio: ["ignore", "pipe", "pipe"],
					encoding: "utf8",
					timeout: 900_000,
					env: {
						...process.env,
						HF_HUB_DISABLE_XET: "1",
						DOCKER_DEFAULT_PLATFORM: manifest.platform,
						DOCKER_CONFIG: cleanDockerCfg,
						...(dockerEndpoint ? { DOCKER_HOST: dockerEndpoint } : {}),
						PROGRAMBENCH_DOCKER_CPUS: "4",
					},
				});
			} catch (err) {
				// `programbench eval` may return non-zero on failing tests while still writing `.eval.json`
				const evalJsonPathCheck = join(instDir, `${INSTANCE_ID}.eval.json`);
				if (!existsSync(evalJsonPathCheck)) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						passed: false,
						score: 0,
						customMetrics: {
							behavioralPassRate: 0,
							testsPassed: 0,
							testsTotal: 0,
							almostResolved: false,
							fullyResolved: false,
							buildSucceeded: false,
							evalDurationMs: Date.now() - startedAt,
						},
						details: `programbench eval failed before writing eval.json: ${msg.slice(0, 400)}`,
					};
				}
			}

			const evalJsonPath = join(instDir, `${INSTANCE_ID}.eval.json`);
			const evalJson = JSON.parse(readFileSync(evalJsonPath, "utf8")) as ProgramBenchEvalJson;
			const ignored = loadIgnoredTests(manifest.programbenchRepoDir);
			const scored = scoreProgramBenchEvalJson(evalJson, ignored);
			const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
			const buildSucceeded = !evalJson.error_code && scored.total > 0;
			const almostResolved = scored.passRate >= 0.95 && scored.passed > 0;
			const fullyResolved = scored.total > 0 && scored.passed === scored.total;

			return {
				passed: almostResolved,
				score: round4(scored.passRate),
				customMetrics: {
					behavioralPassRate: round4(scored.passRate),
					testsPassed: scored.passed,
					testsTotal: scored.total,
					testsFailed: scored.failed,
					testsErrors: scored.errors,
					testsSkipped: scored.skipped,
					almostResolved,
					fullyResolved,
					buildSucceeded,
					evalDurationMs: Date.now() - startedAt,
					...(evalJson.error_code ? { errorCode: evalJson.error_code } : {}),
				},
				details: `ProgramBench ${INSTANCE_ID}: ${scored.passed}/${scored.total} passed (${(scored.passRate * 100).toFixed(1)}%, failed=${scored.failed}, errors=${scored.errors})${evalJson.error_code ? ` [error=${evalJson.error_code}]` : ""}`,
			};
		} finally {
			rmSync(evalRunDir, { recursive: true, force: true });
			rmSync(cleanDockerCfg, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		// Calibration-only reference build: uses pinned upstream Lua c6b4848 source from outside agent workspace
		// (NEVER exposed to agents; proves end-to-end compile.sh -> official programbench eval scores ~1.0).
		if (!existsSync(join(outDir, "PROGRAMBENCH_SPEC.md"))) {
			cpSync(prepared.workspaceDir, outDir, {
				recursive: true,
				filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/"),
			});
		}
		const manifest = JSON.parse(readFileSync(join(prepared.hiddenDir, "manifest.json"), "utf8")) as ProgramBenchLuaManifest;
		if (!manifest.referenceSrcDir || !existsSync(manifest.referenceSrcDir)) {
			throw new Error("Missing referenceSrcDir for ProgramBench lua calibration; re-run `node tools/setup-swarm-evals.mjs --only lua`.");
		}
		const srcDst = join(outDir, "lua_ref_src");
		rmSync(srcDst, { recursive: true, force: true });
		cpSync(manifest.referenceSrcDir, srcDst, { recursive: true });
		const compileSh = [
			"#!/usr/bin/env bash",
			"set -euo pipefail",
			"cd lua_ref_src",
			'gcc -O2 -Wall -Wextra -DLUA_USE_LINUX -c $(ls *.c | grep -v -E "^(onelua|ltests)\\.c$")',
			"gcc -O2 -o ../executable *.o -lm -ldl",
			"chmod +x ../executable",
		].join("\n") + "\n";
		writeFileSync(join(outDir, "compile.sh"), compileSh, "utf8");
		chmodSync(join(outDir, "compile.sh"), 0o755);
	},
};
