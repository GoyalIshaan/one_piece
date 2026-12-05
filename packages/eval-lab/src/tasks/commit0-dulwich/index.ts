import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { assertDockerDaemon, makeDockerMountableTempDir, runDockerContainer } from "../../docker-runner.ts";
import { sha256Dir } from "../../sandbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_DATASET_DIR = join(REPO_ROOT, ".one_piece", "datasets", "commit0-dulwich");

interface DulwichSplit {
	readonly instanceId: string;
	readonly baseCommit: string;
	readonly referenceCommit: string;
	readonly supportFiles: readonly string[];
	readonly publicTestFiles: readonly string[];
	readonly heldOutTestFiles: readonly string[];
	readonly totalTestModules: number;
}

interface DulwichManifest {
	readonly instanceId: string;
	readonly baseCommit: string;
	readonly referenceCommit: string;
	readonly dockerImage: string;
	readonly splitPath: string;
}

function loadDataset(options: Record<string, string>): {
	baseDir: string;
	repoDir: string;
	manifest: DulwichManifest;
	split: DulwichSplit;
} {
	const baseDir = options.datasetDir ? resolve(REPO_ROOT, options.datasetDir) : DEFAULT_DATASET_DIR;
	const manifestPath = join(baseDir, "manifest.json");
	const splitPath = join(baseDir, "test_split.json");
	const repoDir = join(baseDir, "repo");
	if (!existsSync(manifestPath) || !existsSync(splitPath) || !existsSync(join(repoDir, ".git"))) {
		throw new Error(
			`Commit0 dulwich dataset not staged at ${baseDir}. Run \`node tools/setup-swarm-evals.mjs --only dulwich\` first.`,
		);
	}
	return {
		baseDir,
		repoDir,
		manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as DulwichManifest,
		split: JSON.parse(readFileSync(splitPath, "utf8")) as DulwichSplit,
	};
}

function extractCommitToDir(repoDir: string, commitSha: string, outDir: string): void {
	mkdirSync(outDir, { recursive: true });
	const tmpTar = join(outDir, ".__extract.tar");
	try {
		execFileSync("git", ["-C", repoDir, "archive", "--format=tar", "-o", tmpTar, commitSha], { stdio: "ignore" });
		execFileSync("tar", ["-xf", tmpTar, "-C", outDir], { stdio: "ignore" });
	} finally {
		rmSync(tmpTar, { force: true });
	}
}

function initCleanGitRepo(dir: string): void {
	execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "eval@one-piece.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "one-piece-eval"], { cwd: dir, stdio: "ignore" });
	writeFileSync(
		join(dir, ".git", "info", "exclude"),
		[".eval-exec", ".eval-tmp/", ".swarm/", ".one_piece/", "SWARM_SPEC.md", "__pycache__/", "*.pyc", ".pytest_cache/"].join("\n") + "\n",
		"utf8",
	);
	execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-q", "-m", "commit0 dulwich base snapshot"], { cwd: dir, stdio: "ignore" });
}

function writeEvalExecHelper(workDir: string, image: string): void {
	const script = `#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec docker run --rm --init --network=none \\
  --label "onepiece-run=\${ONE_PIECE_RUN_ID:-unknown}" \\
  --memory="4g" --cpus="4" --pids-limit=512 \\
  -v "$ROOT_DIR:/workspace" \\
  -w /workspace \\
  -e PYTHONPATH=/workspace \\
  -e PIP_NO_INDEX=1 \\
  ${image} "$@"
`;
	const p = join(workDir, ".eval-exec");
	writeFileSync(p, script, "utf8");
	chmodSync(p, 0o755);
}

/**
 * Parse pytest summary lines (e.g. `120 passed, 14 failed, 3 errors, 2 skipped in 9.12s`).
 */
export function parsePytestCounts(output: string): {
	passed: number;
	failed: number;
	errors: number;
	skipped: number;
	xfailed: number;
	total: number;
} {
	let passed = 0;
	let failed = 0;
	let errors = 0;
	let skipped = 0;
	let xfailed = 0;
	const lines = output.split(/\r?\n/).reverse();
	for (const line of lines) {
		if (!/(passed|failed|error|skipped)/i.test(line)) continue;
		const mPass = /(\d+)\s+passed/.exec(line);
		const mFail = /(\d+)\s+failed/.exec(line);
		const mErr = /(\d+)\s+errors?/.exec(line);
		const mSkip = /(\d+)\s+skipped/.exec(line);
		const mXfail = /(\d+)\s+xfailed/.exec(line);
		if (mPass || mFail || mErr) {
			passed = mPass ? Number(mPass[1]) : 0;
			failed = mFail ? Number(mFail[1]) : 0;
			errors = mErr ? Number(mErr[1]) : 0;
			skipped = mSkip ? Number(mSkip[1]) : 0;
			xfailed = mXfail ? Number(mXfail[1]) : 0;
			break;
		}
	}
	const total = passed + failed + errors + xfailed;
	return { passed, failed, errors, skipped, xfailed, total };
}

const EXCLUDED_TEST_FILES = new Set(["tests/contrib/test_swift_smoke.py"]);
// Verified canonical collected test counts on commit-0/dulwich reference commit (excluding test_swift_smoke.py)
// so unimplemented stub collection errors NEVER inflate pass rates by shrinking the denominator!
const CANONICAL_HELDOUT_TESTS = 329;
const CANONICAL_PUBLIC_TESTS = 1197;

async function runPytestInContainer(params: {
	image: string;
	workspaceDir: string;
	testPaths: readonly string[];
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<{ counts: ReturnType<typeof parsePytestCounts>; exitCode: number; timedOut: boolean; tail: string }> {
	// Stage into a Colima-mountable temp directory so grading never mutates the artifact directory
	const stageDir = makeDockerMountableTempDir("commit0-dulwich-grade-");
	try {
		cpSync(params.workspaceDir, stageDir, {
			recursive: true,
			filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/") && !src.endsWith("/__pycache__") && !src.includes("/.pytest_cache"),
		});
		const safeTestPaths = params.testPaths.filter((p) => !EXCLUDED_TEST_FILES.has(p));
		const args = [
			"pytest",
			"-q",
			"--tb=no",
			"--no-header",
			"--continue-on-collection-errors",
			"--ignore=tests/contrib/test_swift_smoke.py",
			"--timeout=15",
			...safeTestPaths,
		];
		const res = await runDockerContainer({
			image: params.image,
			command: args,
			workdir: "/workspace",
			mounts: [{ hostPath: stageDir, containerPath: "/workspace" }],
			env: { PYTHONPATH: "/workspace", PIP_NO_INDEX: "1" },
			networkDisabled: true,
			memoryLimit: "4g",
			cpus: "4",
			pidsLimit: 512,
			timeoutMs: params.timeoutMs ?? 240_000,
			signal: params.signal,
		});
		const combined = `${res.stdout}\n${res.stderr}`;
		const counts = parsePytestCounts(combined);
		return {
			counts,
			exitCode: res.exitCode,
			timedOut: res.timedOut,
			tail: combined.trim().slice(-600),
		};
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
	}
}

export const commit0DulwichTask: EvalTask = {
	id: "commit0-dulwich",
	title: "Commit0 dulwich (Pure-Python Git Implementation, 80/20 Split of 1,522 Tests)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 8, 16, 32, 64],
	defaultOptions: {},
	higherIsBetter: true,
	requiresDocker: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		assertDockerDaemon();
		const { repoDir, manifest, split } = loadDataset(options);

		// 1. Extract Commit0 base starter (stubbed dulwich/ modules) into workDir
		extractCommitToDir(repoDir, split.baseCommit, workDir);

		// 2. Stage full reference tree into hiddenDir/reference (sealed outside worker access)
		const refDir = join(hiddenDir, "reference");
		extractCommitToDir(repoDir, split.referenceCommit, refDir);

		// 3. Seal the 20% held-out test modules in hiddenDir/heldout_tests/ and remove them from workDir/tests/
		const heldOutDir = join(hiddenDir, "heldout_tests");
		mkdirSync(heldOutDir, { recursive: true });
		for (const rel of split.heldOutTestFiles) {
			const srcInRef = join(refDir, rel);
			if (existsSync(srcInRef)) {
				const dstHidden = join(heldOutDir, rel);
				mkdirSync(dirname(dstHidden), { recursive: true });
				cpSync(srcInRef, dstHidden);
			}
			rmSync(join(workDir, rel), { force: true });
		}
		// Ensure all 80% public test modules + support files exist cleanly in workDir (excluding gevent monkey-patch smoke test)
		rmSync(join(workDir, "tests/contrib/test_swift_smoke.py"), { force: true });
		for (const rel of [...split.supportFiles, ...split.publicTestFiles]) {
			if (EXCLUDED_TEST_FILES.has(rel)) continue;
			const srcInRef = join(refDir, rel);
			const dstWork = join(workDir, rel);
			if (existsSync(srcInRef) && !existsSync(dstWork)) {
				mkdirSync(dirname(dstWork), { recursive: true });
				cpSync(srcInRef, dstWork);
			}
		}

		writeFileSync(
			join(hiddenDir, "split.json"),
			JSON.stringify({ ...split, dockerImage: manifest.dockerImage }, null, 2) + "\n",
			"utf8",
		);

		// 4. Write offline ./.eval-exec container wrapper & swarm decomposition spec
		writeEvalExecHelper(workDir, manifest.dockerImage);
		const specMd = [
			"# Commit0: Implement `dulwich` (Pure-Python Git) From Stubs",
			"",
			"You are rebuilding the `dulwich` library (`dulwich/`) from Commit0 stubbed modules and docstrings.",
			"",
			"## Execution Environment",
			"- Run Python / pytest inside the pinned offline Python 3.10 container using `./.eval-exec`:",
			"  - Targeted module tests: `./.eval-exec pytest tests/test_objects.py`",
			"  - Public suite check: `./.eval-exec pytest -q tests/`",
			"- Note: An additional **20% stratified held-out test suite** is sealed outside your workspace and runs at final grading. Implement general, spec-faithful behavior—do not hardcode test assertions.",
			"",
			"## Recommended Recursive Swarm Decomposition",
			"- `dulwich/` spans dozens of interdependent modules (`objects.py`, `pack.py`, `refs.py`, `index.py`, `repo.py`, `diff_tree.py`, `patch.py`, `protocol.py`, `client.py`, `server.py`, `porcelain.py`, `config.py`, `walk.py`, `worktree.py`, `ignore.py`, `line_ending.py`, etc.).",
			"- Recursively spawn subsystem Planners and leaf Workers across module clusters, publish shared core invariants (object serialization, SHA/hex formats, exception classes, pack delta contracts) on `#swarm`, and integrate verified module branches continuously.",
		].join("\n");
		writeFileSync(join(workDir, "SWARM_SPEC.md"), specMd + "\n", "utf8");

		// 5. Commit clean git baseline (with zero upstream history leakage)
		initCleanGitRepo(workDir);

		return {
			taskId: this.id,
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: "Implement the full `dulwich` pure-Python Git library (`dulwich/`) from the Commit0 stubs (read `SWARM_SPEC.md`), verifying against the public pytest suite via `./.eval-exec pytest` while ensuring spec-faithful generality for the held-out test suite.",
			rubric:
				"Continuous held-out unit test pass rate (0.0–1.0) across the sealed 20% stratified dulwich test modules, plus full-suite pass rate across all 1,522 upstream tests.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			theoreticalCeiling: 1,
			allowDockerSocket: true,
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, options, signal }): Promise<PublicCheckResult> {
		assertDockerDaemon();
		const { manifest, split } = loadDataset(options);
		const res = await runPytestInContainer({
			image: manifest.dockerImage,
			workspaceDir: artifactDir,
			testPaths: split.publicTestFiles.filter((f) => existsSync(join(artifactDir, f))),
			timeoutMs: 180_000,
			signal,
		});
		const denom = Math.max(CANONICAL_PUBLIC_TESTS, res.counts.total);
		const score = Math.round((res.counts.passed / denom) * 10_000) / 10_000;
		return {
			passed: score >= 0.95 && res.counts.passed > 0,
			score,
			details: `Public pytest: ${res.counts.passed}/${denom} passed (collected=${res.counts.total}, failed=${res.counts.failed}, errors=${res.counts.errors}, skipped=${res.counts.skipped})${res.timedOut ? " [TIMEOUT]" : ""}`,
		};
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		assertDockerDaemon();
		const split = JSON.parse(readFileSync(join(hiddenDir, "split.json"), "utf8")) as DulwichSplit & { dockerImage: string };
		const refDir = join(hiddenDir, "reference");

		// Assemble a clean evaluation workspace containing the candidate's `dulwich/` code
		// paired with the UNMODIFIED canonical upstream top-level `tests/` (preserving `dulwich/tests/utils.py`!).
		const evalStage = makeDockerMountableTempDir("commit0-dulwich-eval-");
		try {
			const normArt = resolve(artifactDir);
			cpSync(normArt, evalStage, {
				recursive: true,
				filter: (src) => {
					const rel = src.slice(normArt.length).replace(/^\/+/, "");
					if (!rel) return true;
					if (rel === ".git" || rel.startsWith(".git/")) return false;
					if (rel === "tests" || rel.startsWith("tests/")) return false;
					return true;
				},
			});
			cpSync(join(refDir, "tests"), join(evalStage, "tests"), { recursive: true });
			rmSync(join(evalStage, "tests/contrib/test_swift_smoke.py"), { force: true });

			const heldRes = await runPytestInContainer({
				image: split.dockerImage,
				workspaceDir: evalStage,
				testPaths: split.heldOutTestFiles,
				timeoutMs: 240_000,
			});
			const pubRes = await runPytestInContainer({
				image: split.dockerImage,
				workspaceDir: evalStage,
				testPaths: split.publicTestFiles,
				timeoutMs: 300_000,
			});

			const heldDenom = Math.max(CANONICAL_HELDOUT_TESTS, heldRes.counts.total);
			const pubDenom = Math.max(CANONICAL_PUBLIC_TESTS, pubRes.counts.total);
			const heldRate = heldDenom > 0 ? heldRes.counts.passed / heldDenom : 0;
			const pubRate = pubDenom > 0 ? pubRes.counts.passed / pubDenom : 0;
			const fullTotal = heldDenom + pubDenom;
			const fullPassed = heldRes.counts.passed + pubRes.counts.passed;
			const fullRate = fullTotal > 0 ? fullPassed / fullTotal : 0;
			const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

			return {
				passed: heldRate >= 0.95 && fullRate >= 0.95 && heldRes.counts.passed > 0,
				score: round4(heldRate),
				customMetrics: {
					heldOutPassRate: round4(heldRate),
					heldOutPassed: heldRes.counts.passed,
					heldOutTotal: heldDenom,
					heldOutCollected: heldRes.counts.total,
					publicPassRate: round4(pubRate),
					publicPassed: pubRes.counts.passed,
					publicTotal: pubDenom,
					publicCollected: pubRes.counts.total,
					fullPassRate: round4(fullRate),
					fullPassed,
					fullTotal,
					generalizationGap: round4(pubRate - heldRate),
				},
				details: `Held-out: ${heldRes.counts.passed}/${heldDenom} (${(heldRate * 100).toFixed(1)}%) | Public: ${pubRes.counts.passed}/${pubDenom} (${(pubRate * 100).toFixed(1)}%) | Full: ${fullPassed}/${fullTotal} (${(fullRate * 100).toFixed(1)}%)`,
			};
		} finally {
			rmSync(evalStage, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		if (!existsSync(join(outDir, "tests"))) {
			cpSync(prepared.workspaceDir, outDir, {
				recursive: true,
				filter: (src) => !src.endsWith("/.git") && !src.includes("/.git/"),
			});
		}
		const refSrc = join(prepared.hiddenDir, "reference", "dulwich");
		rmSync(join(outDir, "dulwich"), { recursive: true, force: true });
		cpSync(refSrc, join(outDir, "dulwich"), { recursive: true });
	},
};
