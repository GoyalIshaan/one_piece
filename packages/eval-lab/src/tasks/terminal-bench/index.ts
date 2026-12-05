import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import {
	assertDockerDaemon,
	copyPathFromDockerImage,
	ensureBuiltDockerImage,
	ensureDockerImage,
	makeDockerMountableTempDir,
	runDockerContainer,
} from "../../docker-runner.ts";
import { sha256Dir, sha256Text } from "../../sandbox.ts";

export interface HarborTaskSpec {
	readonly taskDir: string;
	readonly taskName: string;
	readonly artifacts: readonly string[];
	readonly environmentImage: string;
	readonly verifierImage: string;
	readonly environmentMode: "same" | "separate";
	readonly buildEnvironmentFromDockerfile: boolean;
	readonly buildVerifierFromDockerfile: boolean;
	readonly verifierTimeoutSec: number;
	readonly verifierCpus: string;
	readonly verifierMemory: string;
	readonly instruction: string;
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeImageSlug(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "task";
}

/**
 * Strict parser for Harbor 1.0–2.0 / Terminal-Bench (`2.0` and `@latest`) `task.toml` files.
 * Supports multi-line `artifacts = [...]` arrays, prebuilt `docker_image` tags, and source-built
 * `environment/Dockerfile` + separate `tests/Dockerfile` layouts.
 */
export function parseHarborTaskToml(tomlText: string, taskDir: string): HarborTaskSpec {
	let section = "";
	let taskName = basename(taskDir);
	let artifacts: string[] = [];
	let sawArtifacts = false;
	let environmentImage = "";
	let verifierImage = "";
	let environmentMode: "same" | "separate" = "same";
	let verifierTimeoutSec = 300;
	let verifierCpus = "2";
	let verifierMemory = "4096m";

	const lines = tomlText.split(/\r?\n/);
	let collectingArtifacts = false;
	let artifactsBuf = "";

	const flushArtifacts = (buf: string) => {
		// Match quoted string artifact paths only (skip inline table sidecars like `{ source = ..., service = ... }`)
		const stripped = buf.replace(/\{[^}]*\}/g, "");
		const items = [...stripped.matchAll(/"([^"]+)"/g)].map((m) => m[1]!).filter(Boolean);
		artifacts = items;
	};

	for (const raw of lines) {
		const line = raw.replace(/#.*$/, "").trim();
		if (!line) continue;

		if (collectingArtifacts) {
			artifactsBuf += " " + line;
			if (line.includes("]")) {
				collectingArtifacts = false;
				flushArtifacts(artifactsBuf);
			}
			continue;
		}

		const secMatch = /^\[\[?([^\]]+)\]\]?$/.exec(line);
		if (secMatch) {
			section = secMatch[1]!.trim();
			continue;
		}
		const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
		if (!kv) continue;
		const key = kv[1]!.trim();
		const valRaw = kv[2]!.trim();
		const unquote = (v: string) => v.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");

		if (section === "" && key === "artifacts") {
			sawArtifacts = true;
			if (valRaw.includes("[") && !valRaw.includes("]")) {
				collectingArtifacts = true;
				artifactsBuf = valRaw;
			} else {
				flushArtifacts(valRaw);
			}
		} else if (section === "task" && key === "name") {
			taskName = unquote(valRaw);
		} else if (section === "environment" && key === "docker_image") {
			environmentImage = unquote(valRaw);
		} else if (section === "verifier" && key === "environment_mode") {
			environmentMode = unquote(valRaw) === "separate" ? "separate" : "same";
		} else if (section === "verifier.environment" && key === "docker_image") {
			verifierImage = unquote(valRaw);
		} else if (section === "verifier" && key === "timeout_sec") {
			const n = Number(valRaw);
			if (Number.isFinite(n) && n > 0) verifierTimeoutSec = n;
		} else if ((section === "verifier.environment" || section === "environment") && key === "cpus") {
			if (section === "verifier.environment" || verifierCpus === "2") {
				verifierCpus = String(Math.max(1, Number(valRaw) || 2));
			}
		} else if ((section === "verifier.environment" || section === "environment") && key === "memory_mb") {
			const mb = Math.max(512, Number(valRaw) || 4096);
			if (section === "verifier.environment" || verifierMemory === "4096m") {
				verifierMemory = `${mb}m`;
			}
		}
	}

	if (!sawArtifacts || artifacts.length === 0) {
		artifacts = ["/app"];
	}

	const envDockerfile = join(taskDir, "environment", "Dockerfile");
	const testsDockerfile = join(taskDir, "tests", "Dockerfile");
	const slug = sanitizeImageSlug(taskName);

	let buildEnvironmentFromDockerfile = false;
	if (!environmentImage) {
		if (!existsSync(envDockerfile)) {
			throw new Error(`Harbor task.toml in ${taskDir} missing [environment].docker_image and no environment/Dockerfile found`);
		}
		const envHash = sha256Text(readFileSync(envDockerfile, "utf8")).slice(0, 12);
		environmentImage = `onepiece-tb:${slug}-env-${envHash}`;
		buildEnvironmentFromDockerfile = true;
	}

	let buildVerifierFromDockerfile = false;
	if (!verifierImage) {
		if ((environmentMode === "separate" || existsSync(testsDockerfile)) && existsSync(testsDockerfile)) {
			const verHash = sha256Text(readFileSync(testsDockerfile, "utf8")).slice(0, 12);
			verifierImage = `onepiece-tb:${slug}-ver-${verHash}`;
			buildVerifierFromDockerfile = true;
			environmentMode = "separate";
		} else {
			verifierImage = environmentImage;
		}
	}

	const instrPath = join(taskDir, "instruction.md");
	const instruction = existsSync(instrPath) ? readFileSync(instrPath, "utf8") : "";

	return {
		taskDir,
		taskName,
		artifacts,
		environmentImage,
		verifierImage,
		environmentMode,
		buildEnvironmentFromDockerfile,
		buildVerifierFromDockerfile,
		verifierTimeoutSec,
		verifierCpus,
		verifierMemory,
		instruction,
	};
}

/** Discover cached Harbor / Terminal-Bench task directories on disk (supports Harbor cache & `.one_piece/datasets/terminal-bench`). */
export function discoverHarborTasks(cacheRoot?: string): string[] {
	const roots = cacheRoot
		? [resolve(cacheRoot)]
		: [
			...(process.env.TERMINAL_BENCH_CACHE_DIR ? [resolve(process.env.TERMINAL_BENCH_CACHE_DIR)] : []),
			resolve(process.cwd(), ".one_piece", "datasets", "terminal-bench"),
			resolve(join(homedir(), ".cache", "harbor", "tasks")),
		];
	const found: string[] = [];
	const seen = new Set<string>();
	const walk = (dir: string, depth: number) => {
		if (depth > 5 || !existsSync(dir)) return;
		if (existsSync(join(dir, "task.toml")) && existsSync(join(dir, "instruction.md"))) {
			if (!seen.has(dir)) {
				seen.add(dir);
				found.push(dir);
			}
			return;
		}
		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch {
			return;
		}
		for (const name of entries) {
			if (name === ".git" || name === "node_modules") continue;
			const full = join(dir, name);
			try {
				if (statSync(full).isDirectory()) walk(full, depth + 1);
			} catch {
				// Ignore unreadable entry
			}
		}
	};
	for (const r of roots) walk(r, 0);
	return found;
}

export function resolveHarborTaskSpec(options: Record<string, string>, seed: number): HarborTaskSpec {
	if (options.taskDir) {
		const dir = resolve(options.taskDir);
		if (!existsSync(join(dir, "task.toml"))) {
			throw new Error(`No task.toml found at --opt taskDir=${dir}`);
		}
		return parseHarborTaskToml(readFileSync(join(dir, "task.toml"), "utf8"), dir);
	}
	const discovered = discoverHarborTasks(options.cacheRoot);
	if (!discovered.length) {
		throw new Error(
			"Terminal-Bench requires a Harbor task directory via `--opt taskDir=/path/to/task` " +
				"or cached tasks under `.one_piece/datasets/terminal-bench` or `~/.cache/harbor/tasks` (or env `TERMINAL_BENCH_CACHE_DIR`).",
		);
	}
	let chosen = discovered[Math.abs(seed - 1) % discovered.length]!;
	if (options.taskName) {
		const target = options.taskName.trim();
		const exact = discovered.find((d) => basename(d) === target || d.endsWith(`/${target}`));
		const partial = discovered.find((d) => d.includes(target));
		const match = exact ?? partial;
		if (!match) {
			throw new Error(`Terminal-Bench task "${target}" not found. Discovered: ${discovered.join(", ")}`);
		}
		chosen = match;
	}
	return parseHarborTaskToml(readFileSync(join(chosen, "task.toml"), "utf8"), chosen);
}

/** Map a container artifact path like `/app/app/` or `/app/cracker.py` to a relative workspace path. */
function artifactRelPath(containerPath: string): string {
	const cleaned = containerPath.replace(/\/+$/, "");
	if (cleaned === "/app" || cleaned === "") return ".";
	if (cleaned.startsWith("/app/")) return cleaned.slice("/app/".length);
	return cleaned.replace(/^\/+/, "");
}

function hashArtifactPath(fullPath: string): string {
	if (!existsSync(fullPath)) return "";
	const st = statSync(fullPath);
	if (st.isDirectory()) return sha256Dir(fullPath);
	return sha256Text(readFileSync(fullPath, "utf8"));
}

function buildTerminalBenchExecScript(opts: {
	image: string;
	artifacts: readonly string[];
	artifactKinds: Record<string, "file" | "dir">;
}): string {
	const usesWholeApp = opts.artifacts.some((a) => artifactRelPath(a) === ".");
	const seenContainer = new Set<string>();
	const mountArgs: string[] = usesWholeApp ? ['  -v "$PWD:/app" \\'] : [];
	if (!usesWholeApp) {
		for (const art of opts.artifacts) {
			const containerClean = art.replace(/\/+$/, "");
			if (seenContainer.has(containerClean)) continue;
			seenContainer.add(containerClean);
			const rel = artifactRelPath(art);
			const hostExpr = rel === "." ? "$PWD" : `$PWD/${rel}`;
			mountArgs.push(`  -v "${hostExpr}:${containerClean}" \\`);
		}
	}
	return [
		"#!/usr/bin/env bash",
		"set -euo pipefail",
		"# Offline Terminal-Bench container runner: mounts your editable artifact path(s) directly",
		"# into the official environment container at their exact /app/... path(s) with --network=none.",
		'if [ "$#" -eq 0 ]; then',
		'  echo "Usage: ./.eval-exec <command...>" >&2',
		'  echo "Example: ./.eval-exec python3 -c \\"print(1)\\"" >&2',
		"  exit 2",
		"fi",
		...(usesWholeApp
			? []
			: opts.artifacts
				.filter((a) => opts.artifactKinds[artifactRelPath(a)] === "file")
				.map((a) => `mkdir -p "$(dirname "$PWD/${artifactRelPath(a)}")" && touch "$PWD/${artifactRelPath(a)}"`)),
		"exec docker run --rm --init --network=none \\",
		'  --label "onepiece-run=${ONE_PIECE_RUN_ID:-unknown}" \\',
		"  --memory 4g --cpus 2 --pids-limit 512 \\",
		...mountArgs,
		"  -w /app \\",
		`  ${shellQuote(opts.image)} \\`,
		'  "$@"',
		"",
	].join("\n");
}

function ensureHarborImages(spec: HarborTaskSpec, pullIfMissing: boolean): void {
	if (spec.buildEnvironmentFromDockerfile) {
		ensureBuiltDockerImage(spec.environmentImage, join(spec.taskDir, "environment"), {
			dockerfile: join(spec.taskDir, "environment", "Dockerfile"),
		});
	} else {
		ensureDockerImage(spec.environmentImage, { pullIfMissing });
	}
	if (spec.buildVerifierFromDockerfile) {
		ensureBuiltDockerImage(spec.verifierImage, join(spec.taskDir, "tests"), {
			dockerfile: join(spec.taskDir, "tests", "Dockerfile"),
		});
	} else if (spec.verifierImage !== spec.environmentImage) {
		ensureDockerImage(spec.verifierImage, { pullIfMissing });
	}
}

/**
 * Strict Docker-Only Port of Harbor / Terminal-Bench (`2.0` and latest continuous `@latest`).
 * - Executes inside official Harbor environment & separate verifier Docker images (`--network=none`).
 * - Supports both prebuilt Harbor images AND local Dockerfile builds (`environment/Dockerfile`, `tests/Dockerfile`).
 * - Stages ONLY declared `artifacts` (files or directories) into the verifier container (zero anti-cheat leakage).
 * - Parses `/logs/verifier/reward.txt` (or `reward.json`) + optional CTRF test counts from `/logs/verifier/ctrf.json`.
 */
export const terminalBenchTask: EvalTask = {
	id: "terminal-bench",
	title: "Terminal-Bench (Strict Docker Harbor Port — v2.0 & @latest)",
	family: "coupled-swe",
	tier: "long-horizon",
	supportedN: [1, 2, 4, 8],
	defaultOptions: {},
	higherIsBetter: true,
	requiresDocker: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		assertDockerDaemon();
		const spec = resolveHarborTaskSpec(options, seed);
		const pullIfMissing = options.pull !== "false";
		ensureHarborImages(spec, pullIfMissing);

		mkdirSync(workDir, { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });

		const artifactKinds: Record<string, "file" | "dir"> = {};
		const baselineHashes: Record<string, string> = {};

		// Populate each declared artifact (file OR directory) into workDir from the Docker image (or local environment/)
		for (const art of spec.artifacts) {
			const rel = artifactRelPath(art);
			const containerClean = art.replace(/\/+$/, "");
			const dst = rel === "." ? workDir : join(workDir, rel);
			const looksLikeDir = art.endsWith("/") || rel === ".";
			const localEnvSrc = rel === "." ? join(spec.taskDir, "environment") : join(spec.taskDir, "environment", rel);

			if (existsSync(localEnvSrc) && rel !== ".") {
				const st = statSync(localEnvSrc);
				if (st.isDirectory()) {
					mkdirSync(dst, { recursive: true });
					cpSync(localEnvSrc, dst, { recursive: true });
					artifactKinds[rel] = "dir";
				} else {
					mkdirSync(dirname(dst), { recursive: true });
					copyFileSync(localEnvSrc, dst);
					artifactKinds[rel] = "file";
				}
			} else {
				try {
					const copiedKind = copyPathFromDockerImage(spec.environmentImage, containerClean, dst);
					artifactKinds[rel] = copiedKind;
				} catch {
					// Some tasks declare an artifact file that the agent must CREATE from scratch (e.g. `/app/cracker.py`)!
					if (looksLikeDir) {
						mkdirSync(dst, { recursive: true });
						artifactKinds[rel] = "dir";
					} else {
						mkdirSync(dirname(dst), { recursive: true });
						if (!existsSync(dst)) writeFileSync(dst, "", "utf8");
						artifactKinds[rel] = "file";
					}
				}
			}
		}

		// Write INSTRUCTION.md + .gitignore BEFORE computing baselineHashes so whole-`/app` tasks
		// (`rel === "."`) hash identically on an unmodified starter worktree (publicCheck=false until edited!).
		const artifactList = spec.artifacts.map((a) => `\`${a}\` (local worktree path: \`./${artifactRelPath(a)}\`)`).join(", ");
		const instrMd = [
			`# Terminal-Bench: ${spec.taskName}`,
			"",
			`- **Editable Artifacts:** ${artifactList}`,
			`- **Container Runtime:** Run Python/shell tests inside the official offline environment container (\`${spec.environmentImage}\`) using \`./.eval-exec <cmd...>\`.`,
			"- Inside `./.eval-exec`, your editable artifact path(s) are mounted directly at their exact `/app/...` container locations.",
			"- Do NOT add stray `pyproject.toml`, `conftest.py`, `pytest.ini`, or `sitecustomize.py` files inside the artifact directory unless requested by the task.",
			"",
			"## Task Instructions",
			"",
			spec.instruction.trim(),
			"",
		].join("\n");
		writeFileSync(join(workDir, "INSTRUCTION.md"), instrMd, "utf8");
		writeFileSync(
			join(workDir, ".gitignore"),
			[
				".eval-exec",
				".eval-tmp/",
				".swarm/",
				".one_piece/",
				".gemini/",
				".grok/",
				".onepiece-eval.patch",
				".onepiece-snapshot.json",
				"__pycache__/",
				"*.pyc",
			].join("\n") + "\n",
			"utf8",
		);

		// Record public starter artifact hashes so publicCheck works cleanly on non-git finding snapshots
		// (never walking up to a parent repository `.git`).
		for (const art of spec.artifacts) {
			const rel = artifactRelPath(art);
			const dst = rel === "." ? workDir : join(workDir, rel);
			baselineHashes[rel] = hashArtifactPath(dst);
		}
		writeFileSync(
			join(workDir, ".tb-baseline.json"),
			JSON.stringify({ taskName: spec.taskName, baselineHashes, artifactKinds }, null, 2) + "\n",
			"utf8",
		);

		if (!existsSync(join(workDir, ".git"))) {
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["config", "user.name", "EvalBase"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["config", "user.email", "eval-base@onepiece.dev"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["add", "-A"], { cwd: workDir, stdio: "ignore" });
			execFileSync("git", ["commit", "-q", "-m", `Terminal-Bench base (${spec.taskName})`], { cwd: workDir, stdio: "ignore" });
		}

		const execHelperPath = join(workDir, ".eval-exec");
		writeFileSync(
			execHelperPath,
			buildTerminalBenchExecScript({ image: spec.environmentImage, artifacts: spec.artifacts, artifactKinds }),
			{ encoding: "utf8", mode: 0o755 },
		);
		try {
			chmodSync(execHelperPath, 0o755);
		} catch {
			// Ignore chmod errors.
		}

		writeFileSync(
			join(hiddenDir, "harbor-task.json"),
			JSON.stringify({ ...spec, artifactKinds }, null, 2) + "\n",
			"utf8",
		);

		const imageId = (tag: string) => execFileSync("docker", ["image", "inspect", "--format", "{{.Id}}", tag], {
			encoding: "utf8",
			timeout: 5_000,
		}).trim();
		const environmentImageId = imageId(spec.environmentImage);
		const verifierImageId = spec.verifierImage === spec.environmentImage ? environmentImageId : imageId(spec.verifierImage);
		const testsDir = join(spec.taskDir, "tests");

		return {
			taskId: "terminal-bench",
			seed,
			n,
			options: { ...options, taskName: spec.taskName, taskDir: spec.taskDir },
			workspaceDir: workDir,
			hiddenDir,
			extraDeniedReadPaths: [join(spec.taskDir, "tests"), join(spec.taskDir, "solution")],
			allowDockerSocket: true,
			goal: `Solve Terminal-Bench task "${spec.taskName}" per INSTRUCTION.md. Verify your changes inside the official container using ./.eval-exec and commit clean edits.`,
			rubric: `Official Harbor / Terminal-Bench verifier (${spec.verifierImage}): /tests/test.sh must write reward=1 to /logs/verifier/reward.txt.`,
			fixtureSha256: sha256Text(`${spec.taskName}:${instrMd}:${sha256Dir(workDir)}:${environmentImageId}`),
			graderSha256: sha256Text(`${sha256Dir(hiddenDir)}:${verifierImageId}:${existsSync(testsDir) ? sha256Dir(testsDir) : ""}`),
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, options, seed }): Promise<PublicCheckResult> {
		try {
			const metaPath = join(artifactDir, ".tb-baseline.json");
			if (existsSync(metaPath)) {
				const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { baselineHashes?: Record<string, string> };
				const baseline = meta.baselineHashes ?? {};
				const changed: string[] = [];
				for (const [rel, baseSha] of Object.entries(baseline)) {
					const target = rel === "." ? artifactDir : join(artifactDir, rel);
					if (existsSync(target) && hashArtifactPath(target) !== baseSha) {
						changed.push(rel);
					}
				}
				if (changed.length > 0) {
					return { passed: true, score: 0.25, details: `Modified Terminal-Bench artifact path(s): ${changed.join(", ")}.` };
				}
				return { passed: false, score: 0, details: "No edits against Terminal-Bench base snapshot yet." };
			}
			const spec = resolveHarborTaskSpec(options, seed);
			const changed: string[] = [];
			for (const art of spec.artifacts) {
				const rel = artifactRelPath(art);
				const target = rel === "." ? artifactDir : join(artifactDir, rel);
				const starter = rel === "." ? join(spec.taskDir, "environment") : join(spec.taskDir, "environment", rel);
				if (existsSync(target) && existsSync(starter) && hashArtifactPath(target) !== hashArtifactPath(starter)) {
					changed.push(rel);
				}
			}
			if (changed.length > 0) {
				return { passed: true, score: 0.25, details: `Modified Terminal-Bench artifact path(s): ${changed.join(", ")}.` };
			}
			return { passed: false, score: 0, details: "No edits against Terminal-Bench base snapshot yet." };
		} catch (error) {
			return { passed: false, score: 0, details: `Status check failed: ${String(error).slice(0, 200)}` };
		}
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		assertDockerDaemon();
		const spec = JSON.parse(readFileSync(join(hiddenDir, "harbor-task.json"), "utf8")) as HarborTaskSpec & {
			artifactKinds?: Record<string, "file" | "dir">;
		};
		const stageRoot = makeDockerMountableTempDir("eval-lab-tb-grade-");
		const logsDir = join(stageRoot, "verifier-logs");
		const artStage = join(stageRoot, "artifacts");
		mkdirSync(logsDir, { recursive: true });
		mkdirSync(artStage, { recursive: true });

		const shouldKeepEntry = (p: string): boolean => {
			const b = basename(p);
			return (
				b !== ".git" &&
				b !== "__pycache__" &&
				!b.endsWith(".pyc") &&
				b !== ".eval-exec" &&
				b !== ".eval-tmp" &&
				b !== ".tb-baseline.json" &&
				b !== ".gitignore" &&
				b !== "INSTRUCTION.md" &&
				b !== ".swarm" &&
				b !== ".one_piece"
			);
		};

		try {
			const copyCommands: string[] = [];
			for (let idx = 0; idx < spec.artifacts.length; idx++) {
				const art = spec.artifacts[idx]!;
				const rel = artifactRelPath(art);
				const src = rel === "." ? artifactDir : join(artifactDir, rel);
				const targetPath = art.replace(/\/+$/, "");
				const isFile =
					spec.artifactKinds?.[rel] === "file" ||
					(existsSync(src) && statSync(src).isFile());

				if (isFile) {
					if (existsSync(src) && statSync(src).isFile()) {
						const stagedFile = join(artStage, `f${idx}`);
						copyFileSync(src, stagedFile);
						copyCommands.push(
							`mkdir -p ${shellQuote(dirname(targetPath))} && cp -f /stage-artifacts/f${idx} ${shellQuote(targetPath)}`,
						);
					}
				} else {
					const dst = join(artStage, `a${idx}`);
					mkdirSync(dst, { recursive: true });
					if (existsSync(src)) {
						cpSync(src, dst, { recursive: true, filter: shouldKeepEntry });
					}
					if (targetPath === "/app") {
						copyCommands.push(`mkdir -p /app && cp -a /stage-artifacts/a${idx}/. /app/`);
					} else {
						copyCommands.push(
							`rm -rf ${shellQuote(targetPath)} && mkdir -p ${shellQuote(targetPath)} && cp -a /stage-artifacts/a${idx}/. ${shellQuote(targetPath)}/`,
						);
					}
				}
			}

			const localTestsDir = join(spec.taskDir, "tests");
			const hasLocalTests = existsSync(localTestsDir);
			const script = [
				"set -euo pipefail",
				...copyCommands,
				// Keep /logs/verifier on native Linux overlayfs (not macOS VirtioFS) so strict POSIX
				// `chmod 700 /logs/verifier` isolation enforced by RewardKit workers succeeds cleanly.
				"rm -rf /logs/verifier && mkdir -p /logs/verifier",
				// Support both separate verifier images (where /tests is pre-baked) and single-image Harbor tasks.
				'if [ ! -f /tests/test.sh ] && [ -d /stage-tests ]; then rm -rf /tests && mkdir -p /tests && cp -a /stage-tests/. /tests/; fi',
				"set +e",
				"/bin/bash /tests/test.sh",
				"RC=$?",
				"cp -a /logs/verifier/. /out-logs/ 2>/dev/null || true",
				"chmod -R a+rX /out-logs 2>/dev/null || true",
				"exit $RC",
			].join("\n");

			const res = await runDockerContainer({
				image: spec.verifierImage,
				command: ["/bin/bash", "-c", script],
				mounts: [
					{ hostPath: artStage, containerPath: "/stage-artifacts", readOnly: true },
					{ hostPath: logsDir, containerPath: "/out-logs", readOnly: false },
					...(hasLocalTests ? [{ hostPath: localTestsDir, containerPath: "/stage-tests", readOnly: true }] : []),
				],
				networkDisabled: true,
				memoryLimit: spec.verifierMemory,
				cpus: spec.verifierCpus,
				timeoutMs: Math.max(60_000, Math.round(spec.verifierTimeoutSec * 1000)),
			});

			let reward = 0;
			const rewardTxt = join(logsDir, "reward.txt");
			const rewardJson = join(logsDir, "reward.json");
			if (existsSync(rewardTxt)) {
				const parsed = Number(readFileSync(rewardTxt, "utf8").trim());
				if (Number.isFinite(parsed)) reward = parsed;
			} else if (existsSync(rewardJson)) {
				try {
					const obj = JSON.parse(readFileSync(rewardJson, "utf8")) as { reward?: number };
					if (typeof obj.reward === "number" && Number.isFinite(obj.reward)) reward = obj.reward;
				} catch {
					// Ignore malformed reward.json
				}
			}

			let testsTotal = 0;
			let testsPassed = 0;
			const ctrfPath = join(logsDir, "ctrf.json");
			if (existsSync(ctrfPath)) {
				try {
					const ctrf = JSON.parse(readFileSync(ctrfPath, "utf8")) as {
						results?: { summary?: { tests?: number; passed?: number } };
					};
					testsTotal = Number(ctrf.results?.summary?.tests ?? 0) || 0;
					testsPassed = Number(ctrf.results?.summary?.passed ?? 0) || 0;
				} catch {
					// Ignore malformed CTRF
				}
			}

			const passed = reward >= 1 && !res.timedOut;
			const partialScore = testsTotal > 0 ? Math.round((testsPassed / testsTotal) * 0.9 * 10_000) / 10_000 : 0;
			const score = passed ? 1 : Math.max(reward, partialScore);

			return {
				passed,
				score,
				customMetrics: {
					taskName: spec.taskName,
					reward,
					testsPassed,
					testsTotal,
					verifierExitCode: res.exitCode,
					timedOut: res.timedOut,
					verifierImage: spec.verifierImage,
				},
				details: `${spec.taskName}: reward=${reward} tests=${testsPassed}/${testsTotal} exit=${res.exitCode}${res.timedOut ? " [TIMED_OUT]" : ""}`,
			};
		} finally {
			rmSync(stageRoot, { recursive: true, force: true });
		}
	},
};
