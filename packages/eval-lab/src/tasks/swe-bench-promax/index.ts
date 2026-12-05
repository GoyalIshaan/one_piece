import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import {
	assertDockerDaemon,
	ensureDockerImage,
	ensureScrubbedDockerRepoCache,
	extractFullGitPatch,
	makeDockerMountableTempDir,
	runDockerContainer,
} from "../../docker-runner.ts";
import { sha256Dir, sha256Text } from "../../sandbox.ts";

export interface SweBenchProMaxInstance {
	readonly instance_id: string;
	readonly repo: string;
	readonly language: string;
	readonly problem_statement: string;
	readonly hints_text?: string;
	readonly base_commit: string;
	readonly environment_setup_commit?: string;
	readonly patch?: string;
	readonly test_patch?: string;
	readonly image_name: string;
	readonly working_dir: string;
	readonly created_at?: number;
	readonly eval_script: string;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_DATASET_PATH = join(
	REPO_ROOT,
	".one_piece",
	"datasets",
	"swe-bench-promax",
	"repo",
	"data",
	"swe-bench-promax.json",
);
const DEFAULT_EVAL_PATH = join(
	REPO_ROOT,
	".one_piece",
	"datasets",
	"swe-bench-promax",
	"repo",
	"data",
	"eval.json",
);

const PROMAX_EXCLUDE_PATTERNS = [
	"ISSUE.md",
	".eval-exec",
	".eval-tmp/",
	".swarm/",
	".one_piece/",
	".gemini/",
	".grok/",
	".onepiece-eval.patch",
	".onepiece-snapshot.json",
];

const PROMAX_OFFLINE_ENV: Record<string, string> = {
	PIP_NO_INDEX: "1",
	UV_OFFLINE: "1",
	CARGO_NET_OFFLINE: "true",
	GOPROXY: "off",
	GOSUMDB: "off",
	npm_config_offline: "true",
	pnpm_config_offline: "true",
	YARN_ENABLE_NETWORK: "0",
	COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
	HF_HUB_OFFLINE: "1",
	TRANSFORMERS_OFFLINE: "1",
	HF_DATASETS_OFFLINE: "1",
};

const OFFLINE_HOST_IPV4 = "172.17.0.2";
const TEST_PATCH_APPLY_FAILED_MARKER = "OMNIGRIL_TEST_PATCH_APPLY_FAILED=1";
const FLAKY_RETRY_PATTERNS: readonly RegExp[] = [/initialize timeout: Elapsed/, /timeout: Elapsed\(\(\)\)/];
const FLAKY_MAX_RETRIES = 2;

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeHostname(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
	return (cleaned.slice(0, 63).replace(/-+$/g, "") || "promax");
}

function appendGitExcludes(repoDir: string, patterns: readonly string[]): void {
	const infoDir = join(repoDir, ".git", "info");
	mkdirSync(infoDir, { recursive: true });
	const excludeFile = join(infoDir, "exclude");
	const current = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
	const existing = new Set(current.split(/\r?\n/).map((l) => l.trim()));
	const missing = patterns.filter((p) => !existing.has(p));
	if (missing.length) {
		const prefix = current.length && !current.endsWith("\n") ? "\n" : "";
		appendFileSync(excludeFile, `${prefix}${missing.join("\n")}\n`, "utf8");
	}
}

export function extractProMaxModelPatch(artifactDir: string): string {
	const abs = resolve(artifactDir);
	const frozenPatch = join(abs, ".onepiece-eval.patch");
	if (existsSync(frozenPatch)) {
		return readFileSync(frozenPatch, "utf8");
	}
	return extractFullGitPatch(
		abs,
		[
			"ISSUE.md",
			".eval-exec",
			".eval-tmp",
			".swarm",
			".one_piece",
			".gemini",
			".grok",
			".onepiece-eval.patch",
			".onepiece-snapshot.json",
		],
		{ binary: true },
	);
}

export function extractOmnigrilExitCode(text: string): number | null {
	// Prefer anchored matches (ignoring bash `set -x` xtrace lines like `+ echo OMNIGRIL_EXIT_CODE=1`)
	const anchored = [...text.matchAll(/^OMNIGRIL_EXIT_CODE=(\d+)\s*$/gm)];
	if (anchored.length > 0) {
		return Number(anchored[anchored.length - 1]![1]);
	}
	const fallback = [...text.matchAll(/OMNIGRIL_EXIT_CODE=(\d+)\s*$/gm)];
	if (fallback.length > 0) {
		return Number(fallback[fallback.length - 1]![1]);
	}
	return null;
}

export type ProMaxEvalReason =
	| "SUCCESS"
	| "EMPTY_PATCH"
	| "APPLY_FAILED"
	| "TEST_PATCH_APPLY_FAILED"
	| "TIMEOUT_EVAL"
	| "NON_ZERO_EXIT";

export function parseProMaxEvalOutput(
	stdout: string,
	stderr: string,
	dockerExitCode: number,
	applySuccess: boolean,
): { readonly passed: boolean; readonly reason: ProMaxEvalReason; readonly scriptExitCode: number | null } {
	if (!applySuccess) {
		return { passed: false, reason: "APPLY_FAILED", scriptExitCode: null };
	}
	const combined = `${stdout}\n${stderr}`;
	if (combined.includes(TEST_PATCH_APPLY_FAILED_MARKER)) {
		return {
			passed: false,
			reason: "TEST_PATCH_APPLY_FAILED",
			scriptExitCode: extractOmnigrilExitCode(combined),
		};
	}
	const scriptExitCode = extractOmnigrilExitCode(combined);
	if (scriptExitCode !== null) {
		if (scriptExitCode === 0 && dockerExitCode === 0) {
			return { passed: true, reason: "SUCCESS", scriptExitCode };
		}
		return { passed: false, reason: "NON_ZERO_EXIT", scriptExitCode };
	}
	if (dockerExitCode !== 0) {
		return { passed: false, reason: "NON_ZERO_EXIT", scriptExitCode: null };
	}
	return { passed: true, reason: "SUCCESS", scriptExitCode: null };
}

export function isFlakyProMaxResult(reason: ProMaxEvalReason, stdout: string, stderr: string): boolean {
	if (reason !== "NON_ZERO_EXIT") return false;
	const blob = `${stdout}\n${stderr}`;
	return FLAKY_RETRY_PATTERNS.some((re) => re.test(blob));
}

export function loadSweBenchProMaxDataset(options: Record<string, string> = {}): {
	readonly instances: readonly SweBenchProMaxInstance[];
	readonly datasetPath: string;
	readonly evalPath: string;
} {
	const datasetPath = resolve(options.dataset ?? process.env.SWE_BENCH_PROMAX_JSON ?? DEFAULT_DATASET_PATH);
	const evalPath = resolve(options.eval ?? process.env.SWE_BENCH_PROMAX_EVAL_JSON ?? DEFAULT_EVAL_PATH);
	if (!existsSync(datasetPath)) {
		throw new Error(
			`SWE-Bench-ProMax dataset JSON not found at "${datasetPath}". ` +
				`Pass --opt dataset=/path/to/swe-bench-promax.json or set SWE_BENCH_PROMAX_JSON.`,
		);
	}
	if (!existsSync(evalPath)) {
		throw new Error(
			`SWE-Bench-ProMax eval JSON not found at "${evalPath}". ` +
				`Pass --opt eval=/path/to/eval.json or set SWE_BENCH_PROMAX_EVAL_JSON.`,
		);
	}
	const rawRows = JSON.parse(readFileSync(datasetPath, "utf8")) as Array<Record<string, unknown>>;
	const evalMap = JSON.parse(readFileSync(evalPath, "utf8")) as Record<string, { eval_script?: string }>;
	const instances: SweBenchProMaxInstance[] = rawRows.map((row) => {
		const id = String(row.instance_id);
		const evalScript = evalMap[id]?.eval_script;
		if (!evalScript) {
			throw new Error(`Missing eval_script in ${evalPath} for SWE-Bench-ProMax instance "${id}"`);
		}
		return {
			instance_id: id,
			repo: String(row.repo),
			language: String(row.language ?? "unknown"),
			problem_statement: String(row.problem_statement ?? ""),
			hints_text: typeof row.hints_text === "string" ? row.hints_text : undefined,
			base_commit: String(row.base_commit),
			environment_setup_commit:
				typeof row.environment_setup_commit === "string" ? row.environment_setup_commit : undefined,
			patch: typeof row.patch === "string" ? row.patch : undefined,
			test_patch: typeof row.test_patch === "string" ? row.test_patch : undefined,
			image_name: String(row.image_name),
			working_dir: String(row.working_dir || "/testbed"),
			created_at: typeof row.created_at === "number" ? row.created_at : undefined,
			eval_script: evalScript,
		};
	});
	return { instances, datasetPath, evalPath };
}

export function loadSweBenchProMaxInstance(options: Record<string, string>, seed: number): SweBenchProMaxInstance {
	const { instances, datasetPath } = loadSweBenchProMaxDataset(options);
	if (options.instanceId) {
		const found = instances.find((r) => r.instance_id === options.instanceId);
		if (!found) {
			throw new Error(`SWE-Bench-ProMax instance "${options.instanceId}" not found in ${datasetPath}`);
		}
		return found;
	}
	const langFilter = options.language?.toLowerCase();
	const pool = langFilter ? instances.filter((r) => r.language.toLowerCase() === langFilter) : instances;
	if (!pool.length) {
		throw new Error(`No SWE-Bench-ProMax instances matched language="${langFilter}" in ${datasetPath}`);
	}
	return pool[Math.abs(seed - 1) % pool.length]!;
}

function buildProMaxExecHelperScript(opts: {
	image: string;
	platform: string;
	baseCommit: string;
	workingDir: string;
	memory: string;
	cpus: string;
}): string {
	const envFlags = Object.entries(PROMAX_OFFLINE_ENV)
		.map(([k, v]) => `  -e ${shellQuote(`${k}=${v}`)} \\`)
		.join("\n");
	return [
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"# Offline SWE-Bench-ProMax container runner: applies your current git diff onto the image's",
		"# pristine /testbed with --network=none and all offline package-manager env vars.",
		'if [ "$#" -eq 0 ]; then',
		'  echo "Usage: ./.eval-exec <command...>" >&2',
		'  echo "Example: ./.eval-exec pytest tests/test_example.py" >&2',
		"  exit 2",
		"fi",
		'BASE_SHA="$(git rev-list --max-parents=0 HEAD | head -n 1)"',
		'if [[ "$PWD" == "$HOME"/* ]]; then BASE_TMP="$PWD/.eval-tmp"; else BASE_TMP="$HOME/.cache/onepiece-docker-tmp"; fi',
		'mkdir -p "${BASE_TMP}"',
		'TMP_DIR="$(mktemp -d "${BASE_TMP}/op-pmx-exec.XXXXXX")"',
		'TMP_IDX="${TMP_DIR}/index"',
		'PATCH_FILE="${TMP_DIR}/agent.patch"',
		'trap \'rm -rf "${TMP_DIR}"\' EXIT',
		'GIT_INDEX_FILE="${TMP_IDX}" git -c core.filemode=false read-tree HEAD',
		'GIT_INDEX_FILE="${TMP_IDX}" git -c core.filemode=false add -A -- .',
		'GIT_INDEX_FILE="${TMP_IDX}" git -c core.filemode=false diff --cached --ignore-submodules=dirty --binary "${BASE_SHA}" -- . \\',
		'  ":(exclude)ISSUE.md" ":(exclude).eval-exec" ":(exclude).eval-tmp" \\',
		'  ":(exclude).swarm" ":(exclude).one_piece" ":(exclude).gemini" ":(exclude).grok" \\',
		'  ":(exclude).onepiece-eval.patch" ":(exclude).onepiece-snapshot.json" > "${PATCH_FILE}"',
		'CNAME="op-pmx-exec-$$-${RANDOM}"',
		'HNAME="$(echo "$CNAME" | tr -cd \'a-zA-Z0-9-\' | cut -c1-63)"',
		"docker run --rm --init --network=none \\",
		'  --label "onepiece-run=${ONE_PIECE_RUN_ID:-unknown}" \\',
		`  --platform ${shellQuote(opts.platform)} \\`,
		'  --hostname "${HNAME}" \\',
		`  --add-host "\${HNAME}:${OFFLINE_HOST_IPV4}" \\`,
		'  --add-host "${HNAME}:127.0.0.1" \\',
		'  -e "HOSTNAME=${HNAME}" \\',
		`  --memory ${shellQuote(opts.memory)} --memory-swap ${shellQuote(opts.memory)} --cpus ${shellQuote(opts.cpus)} --pids-limit 512 \\`,
		envFlags,
		'  -v "${PATCH_FILE}:/tmp/agent.patch:ro" \\',
		`  ${shellQuote(opts.image)} \\`,
		`  /bin/bash -c 'set -euo pipefail; export PATH="/usr/local/go/bin:/usr/local/cargo/bin:/root/.cargo/bin:/root/.local/bin:$PATH"; cd /testbed; if [ -s /tmp/agent.patch ]; then git apply /tmp/agent.patch || patch --batch --fuzz=5 -p1 -i /tmp/agent.patch; fi; cd "$1"; shift; exec "$@"' _ ${shellQuote(opts.workingDir)} "$@"`,
		"",
	].join("\n");
}

/**
 * Strict Docker-Only Port of SWE-Bench-ProMax (`swe-bench-promax`).
 * - Official upstream Linux container execution (`--network=none`, offline package-manager env,
 *   authoritative per-instance `eval.json` scripts & `OMNIGRIL_EXIT_CODE` protocol).
 * - Shared scrubbed base-repo cache + `git clone --local --shared` (zero redundant Docker extractions).
 * - Anti-cheat git history scrubbing + offline `./.eval-exec` helper for building & testing inside the exact container.
 */
export const sweBenchProMaxTask: EvalTask = {
	id: "swe-bench-promax",
	title: "SWE-Bench-ProMax (Strict Docker Multilingual Large-Scale Refactoring)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 2, 4, 8],
	defaultOptions: { platform: "linux/amd64", memory: "6g", cpus: "4" },
	higherIsBetter: true,
	requiresDocker: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		assertDockerDaemon();
		const inst = loadSweBenchProMaxInstance(options, seed);
		const pullIfMissing = options.pull !== "false";
		const platform = options.platform ?? "linux/amd64";
		const memory = options.memory ?? process.env.PROMAX_DOCKER_MEMORY ?? "6g";
		const cpus = options.cpus ?? process.env.PROMAX_DOCKER_CPUS ?? "4";

		ensureDockerImage(inst.image_name, { pullIfMissing, platform });

		const cacheRoot = resolve(
			options.cacheDir ?? join(homedir(), ".cache", "onepiece-promax-cache"),
		);
		const cachedBase = ensureScrubbedDockerRepoCache({
			image: inst.image_name,
			containerSrcPath: "/testbed",
			baseCommit: inst.base_commit,
			cacheDir: join(cacheRoot, `${inst.instance_id}-${inst.base_commit.slice(0, 12)}`),
			platform,
		});

		mkdirSync(hiddenDir, { recursive: true });
		if (existsSync(workDir) && readdirSync(workDir).length === 0) {
			rmSync(workDir, { recursive: true, force: true });
		}
		if (existsSync(workDir)) {
			execFileSync("git", ["init", "-q"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["fetch", "--quiet", cachedBase, "HEAD"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["reset", "--hard", "-q", "FETCH_HEAD"], { cwd: workDir, stdio: "ignore" });
		} else {
			execFileSync("git", ["clone", "--quiet", "--local", "--shared", cachedBase, workDir], { stdio: "ignore" });
		}
		execFileSync("git", ["config", "core.filemode", "false"], { cwd: workDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "eval-base@onepiece.dev"], { cwd: workDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "EvalBase"], { cwd: workDir, stdio: "ignore" });
		appendGitExcludes(workDir, PROMAX_EXCLUDE_PATTERNS);

		const execHelperPath = join(workDir, ".eval-exec");
		writeFileSync(
			execHelperPath,
			buildProMaxExecHelperScript({
				image: inst.image_name,
				platform,
				baseCommit: inst.base_commit,
				workingDir: inst.working_dir,
				memory,
				cpus,
			}),
			{ encoding: "utf8", mode: 0o755 },
		);
		try {
			chmodSync(execHelperPath, 0o755);
		} catch {
			// Ignore chmod errors.
		}

		const issueMd =
			[
				`# SWE-Bench-ProMax: ${inst.instance_id}`,
				"",
				`- **Repository:** \`${inst.repo}\``,
				`- **Language:** \`${inst.language}\``,
				`- **Base Commit:** \`${inst.base_commit.slice(0, 12)}\``,
				`- **Container Working Directory:** \`${inst.working_dir}\``,
				`- **Test & Build Environment:** Run build/test commands inside the official offline Linux container (\`${inst.image_name}\`) using \`./.eval-exec <cmd...>\`.`,
				"  - `./.eval-exec` automatically applies your current workspace git diff onto `/testbed` inside the isolated offline container and executes from the container working directory.",
				"",
				"## Issue Description",
				"",
				inst.problem_statement.trim(),
				"",
				"## Deliverable Requirements",
				"- Implement the required refactoring/changes directly in this repository.",
				"- Do NOT modify existing test files unless explicitly requested by the issue.",
				"- Use `./.eval-exec ...` to compile, run relevant tests, and verify behavior inside the official Linux environment.",
				"- Your final git diff relative to the base commit will be graded offline inside the official SWE-Bench-ProMax container.",
			].join("\n") + "\n";
		writeFileSync(join(workDir, "ISSUE.md"), issueMd, "utf8");

		writeFileSync(
			join(hiddenDir, "instance.json"),
			JSON.stringify({ ...inst, platform, memory, cpus }, null, 2) + "\n",
			"utf8",
		);
		writeFileSync(join(hiddenDir, "eval_script.sh"), inst.eval_script, "utf8");

		const baseTreeSha = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
			cwd: workDir,
			encoding: "utf8",
			timeout: 10_000,
		}).trim();

		return {
			taskId: "swe-bench-promax",
			seed,
			n,
			options: { ...options, instanceId: inst.instance_id, language: inst.language, platform },
			workspaceDir: workDir,
			hiddenDir,
			goal: `Resolve SWE-Bench-ProMax issue ${inst.instance_id} (${inst.language}, ${inst.repo}) per ISSUE.md. Verify your build and tests with ./.eval-exec and leave clean, minimal edits in the worktree.`,
			rubric:
				"Official SWE-Bench-ProMax resolution: the generated patch must apply cleanly and pass the official offline eval script (OMNIGRIL_EXIT_CODE=0) inside the task container.",
			fixtureSha256: sha256Text(`${baseTreeSha}:${issueMd}`),
			graderSha256: sha256Dir(hiddenDir),
			allowDockerSocket: true,
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir }): Promise<PublicCheckResult> {
		try {
			const patch = extractProMaxModelPatch(artifactDir);
			if (!patch.trim()) {
				return { passed: false, score: 0, details: "Empty git diff (no source modifications yet)." };
			}
			const changedFiles = [...patch.matchAll(/^\+\+\+\s+b\/(.+)$/gm)].map((m) => m[1]!);
			const lineCount = patch.split("\n").length;
			return {
				passed: true,
				score: 0.25,
				details: `Non-empty patch (${lineCount} lines, ${changedFiles.length} file(s) modified, ${Buffer.byteLength(patch, "utf8")} bytes).`,
			};
		} catch (error) {
			return { passed: false, score: 0, details: `Patch extraction failed: ${String(error).slice(0, 220)}` };
		}
	},

	async grade({ artifactDir, hiddenDir, options }): Promise<GradeReport> {
		assertDockerDaemon();
		const inst = JSON.parse(readFileSync(join(hiddenDir, "instance.json"), "utf8")) as SweBenchProMaxInstance & {
			platform?: string;
			memory?: string;
			cpus?: string;
		};
		const evalScript = readFileSync(join(hiddenDir, "eval_script.sh"), "utf8");
		const patch = extractProMaxModelPatch(artifactDir);
		const patchBytes = Buffer.byteLength(patch, "utf8");
		const patchLines = patch.trim() ? patch.split("\n").length : 0;
		const changedFiles = [...patch.matchAll(/^\+\+\+\s+b\/(.+)$/gm)].map((m) => m[1]!);

		if (!patch.trim()) {
			return {
				passed: false,
				score: 0,
				customMetrics: {
					instanceId: inst.instance_id,
					repo: inst.repo,
					language: inst.language,
					workingDir: inst.working_dir,
					resolved: false,
					evalReason: "EMPTY_PATCH",
					patchBytes: 0,
					patchLines: 0,
					changedFilesCount: 0,
					dockerImage: inst.image_name,
				},
				details: `No edits produced for ${inst.instance_id} (${inst.language}).`,
			};
		}

		const evalDir = makeDockerMountableTempDir("op-promax-grade-");
		writeFileSync(join(evalDir, "model.patch"), patch, "utf8");
		writeFileSync(join(evalDir, "evaluate.sh"), evalScript, "utf8");

		// Persist a copy of model.patch inside hiddenDir/eval-stage for post-run telemetry & preds.json collection
		const archiveEvalDir = join(hiddenDir, "eval-stage");
		mkdirSync(archiveEvalDir, { recursive: true });
		writeFileSync(join(archiveEvalDir, "model.patch"), patch, "utf8");

		const memory = options.memory ?? inst.memory ?? process.env.PROMAX_DOCKER_MEMORY ?? "6g";
		const cpus = options.cpus ?? inst.cpus ?? process.env.PROMAX_DOCKER_CPUS ?? "4";
		const platform = options.platform ?? inst.platform ?? "linux/amd64";
		const timeoutMs = Number(options.evalTimeoutMs ?? 15 * 60_000);

		const script = [
			"set -u",
			'export PATH="/usr/local/go/bin:/usr/local/cargo/bin:/root/.cargo/bin:/root/.local/bin:$PATH"',
			"cd /testbed",
			"if [ -s /eval-stage/model.patch ]; then",
			'  if ! (git apply -v /eval-stage/model.patch || patch -p1 < /eval-stage/model.patch); then',
			'    echo "__ONEPIECE_PROMAX_APPLY_FAILED=1"',
			"    exit 1",
			"  fi",
			"fi",
			"bash /eval-stage/evaluate.sh",
		].join("\n");

		let lastParsed: { passed: boolean; reason: ProMaxEvalReason; scriptExitCode: number | null } = {
			passed: false,
			reason: "NON_ZERO_EXIT",
			scriptExitCode: null,
		};
		let lastRes: Awaited<ReturnType<typeof runDockerContainer>> | undefined;
		let flakyRetries = 0;

		try {
			for (let attempt = 0; attempt <= FLAKY_MAX_RETRIES; attempt++) {
				const hostname = sanitizeHostname(`pmx-${randomBytes(4).toString("hex")}`);
				const res = await runDockerContainer({
					image: inst.image_name,
					platform,
					command: ["/bin/bash", "-c", script],
					mounts: [{ hostPath: evalDir, containerPath: "/eval-stage", readOnly: true }],
					env: { ...PROMAX_OFFLINE_ENV, HOSTNAME: hostname },
					hostname,
					addHosts: [`${hostname}:${OFFLINE_HOST_IPV4}`, `${hostname}:127.0.0.1`],
					networkDisabled: true,
					memoryLimit: memory,
					memorySwap: memory,
					cpus,
					pidsLimit: 1024,
					timeoutMs,
				});
				lastRes = res;

				if (res.timedOut) {
					lastParsed = { passed: false, reason: "TIMEOUT_EVAL", scriptExitCode: null };
					break;
				}
				const combined = `${res.stdout}\n${res.stderr}`;
				const applyFailed = combined.includes("__ONEPIECE_PROMAX_APPLY_FAILED=1");
				lastParsed = parseProMaxEvalOutput(res.stdout, res.stderr, res.exitCode, !applyFailed);
				if (lastParsed.passed || !isFlakyProMaxResult(lastParsed.reason, res.stdout, res.stderr)) {
					break;
				}
				if (attempt < FLAKY_MAX_RETRIES) {
					flakyRetries += 1;
				}
			}
		} finally {
			rmSync(evalDir, { recursive: true, force: true });
		}

		const tail = `${lastRes?.stdout ?? ""}\n${lastRes?.stderr ?? ""}`.trim().slice(-400);
		return {
			passed: lastParsed.passed,
			score: lastParsed.passed ? 1 : 0,
			customMetrics: {
				instanceId: inst.instance_id,
				repo: inst.repo,
				language: inst.language,
				workingDir: inst.working_dir,
				resolved: lastParsed.passed,
				evalReason: lastParsed.reason,
				scriptExitCode: lastParsed.scriptExitCode ?? -1,
				dockerExitCode: lastRes?.exitCode ?? -1,
				timedOut: lastRes?.timedOut ?? false,
				evalWallMs: lastRes?.wallClockMs ?? 0,
				patchLines,
				patchBytes,
				changedFilesCount: changedFiles.length,
				flakyRetries,
				dockerImage: inst.image_name,
			},
			details: `${inst.instance_id} (${inst.language}): resolved=${lastParsed.passed} reason=${lastParsed.reason} scriptExit=${lastParsed.scriptExitCode ?? "none"} dockerExit=${lastRes?.exitCode ?? "?"} patch=${patchBytes}B (${changedFiles.length} files)${lastParsed.passed ? "" : ` | tail=${tail.replace(/\s+/g, " ").slice(-200)}`}`,
		};
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const inst = JSON.parse(readFileSync(join(prepared.hiddenDir, "instance.json"), "utf8")) as SweBenchProMaxInstance;
		if (!inst.patch) throw new Error(`Instance ${inst.instance_id} has no gold patch.`);
		const patchFile = join(prepared.hiddenDir, "gold.patch");
		writeFileSync(patchFile, inst.patch, "utf8");
		execFileSync("git", ["apply", patchFile], { cwd: outDir });
		execFileSync("git", ["add", "-A"], { cwd: outDir });
		execFileSync("git", ["commit", "-q", "-m", "gold reference"], { cwd: outDir });
	},
};
