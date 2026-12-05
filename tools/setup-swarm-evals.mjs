#!/usr/bin/env node
/**
 * Idempotent dataset & Docker image staging script for the 3 real-world swarm eval environments:
 *   1. `cpython` -> `.one_piece/datasets/cpython-docs/` (pinned CPython v3.13.1 Doc/ corpus)
 *   2. `dulwich` -> `.one_piece/datasets/commit0-dulwich/` (commit-0/dulwich base+ref + 80/20 test split + Py3.10 image)
 *   3. `lua`     -> `.one_piece/datasets/programbench-lua/` (facebookresearch/programbench + lua__lua.c6b4848 cleanroom image + blobs)
 *
 * Usage:
 *   node tools/setup-swarm-evals.mjs [--only cpython,dulwich,lua] [--force]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATASETS_ROOT = join(ROOT, ".one_piece", "datasets");

const CPYTHON_TAG = "v3.13.1";
const DULWICH_REPO_URL = "https://github.com/commit-0/dulwich.git";
const DULWICH_BASE_COMMIT = "284c1d4b73a3f921eb1940b9fe154e52e9075af0";
const DULWICH_REF_COMMIT = "21e1ba8a61149fa966640e81019c33bce93b37f2";
const DULWICH_IMAGE = "onepiece-commit0-dulwich:py310";

const PROGRAMBENCH_REPO_URL = "https://github.com/facebookresearch/programbench.git";
const PROGRAMBENCH_LUA_ID = "lua__lua.c6b4848";
const PROGRAMBENCH_LUA_CLEANROOM_IMAGE = "programbench/lua_1776_lua.c6b4848:task_cleanroom_v6";
const PROGRAMBENCH_LUA_EVAL_IMAGE = "programbench/lua_1776_lua.c6b4848:task_v6";

const { values } = parseArgs({
	options: {
		only: { type: "string" },
		force: { type: "boolean", default: false },
	},
});

const requested = new Set(
	(values.only ?? "cpython,dulwich,lua")
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean),
);
const FORCE = Boolean(values.force);

function run(cmd, args, opts = {}) {
	console.log(`  $ ${cmd} ${args.join(" ")}`);
	return execFileSync(cmd, args, {
		stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
		encoding: "utf8",
		timeout: opts.timeout ?? 900_000,
		cwd: opts.cwd,
		env: { ...process.env, ...(opts.env ?? {}) },
	});
}

function walkFiles(dir, exts, out = []) {
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, ent.name);
		if (ent.isDirectory()) walkFiles(full, exts, out);
		else if (!exts || exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
	}
	return out;
}

function sha256File(p) {
	return createHash("sha256").update(readFileSync(p)).digest("hex");
}

function setupCpython() {
	console.log("\n=== [1/3] Staging CPython Docs Corpus (v3.13.1) ===");
	const baseDir = join(DATASETS_ROOT, "cpython-docs");
	const rawDir = join(baseDir, "raw");
	const manifestPath = join(baseDir, "manifest.json");
	if (!FORCE && existsSync(manifestPath) && existsSync(rawDir)) {
		const m = JSON.parse(readFileSync(manifestPath, "utf8"));
		console.log(`  Already staged: ${m.fileCount} .rst files (tag=${m.tag}, sha=${m.corpusSha256.slice(0, 12)})`);
		return;
	}
	rmSync(baseDir, { recursive: true, force: true });
	mkdirSync(baseDir, { recursive: true });
	const tmpClone = join(baseDir, "_clone");
	run("git", [
		"clone",
		"--depth",
		"1",
		"--filter=blob:none",
		"--sparse",
		"--branch",
		CPYTHON_TAG,
		"https://github.com/python/cpython.git",
		tmpClone,
	]);
	run("git", ["-C", tmpClone, "sparse-checkout", "set", "Doc"]);
	const srcDoc = join(tmpClone, "Doc");
	const rstFiles = walkFiles(srcDoc, [".rst"])
		.map((f) => relative(srcDoc, f))
		.sort();
	mkdirSync(rawDir, { recursive: true });
	const hash = createHash("sha256");
	for (const rel of rstFiles) {
		const src = join(srcDoc, rel);
		const dst = join(rawDir, rel);
		mkdirSync(dirname(dst), { recursive: true });
		const buf = readFileSync(src);
		writeFileSync(dst, buf);
		hash.update(`${rel}:${buf.length}\n`);
		hash.update(buf);
	}
	rmSync(tmpClone, { recursive: true, force: true });
	const manifest = {
		tag: CPYTHON_TAG,
		source: "https://github.com/python/cpython",
		fileCount: rstFiles.length,
		corpusSha256: hash.digest("hex"),
		files: rstFiles,
		stagedAt: new Date().toISOString(),
	};
	writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
	console.log(`  Staged ${rstFiles.length} CPython .rst docs -> ${rawDir}`);
}

function setupDulwich() {
	console.log("\n=== [2/3] Staging Commit0 dulwich (jelmer/dulwich, Py3.10 Docker + 80/20 test split) ===");
	const baseDir = join(DATASETS_ROOT, "commit0-dulwich");
	const repoDir = join(baseDir, "repo");
	const splitPath = join(baseDir, "test_split.json");
	const manifestPath = join(baseDir, "manifest.json");
	mkdirSync(baseDir, { recursive: true });

	if (FORCE || !existsSync(join(repoDir, ".git"))) {
		rmSync(repoDir, { recursive: true, force: true });
		run("git", ["clone", DULWICH_REPO_URL, repoDir]);
	}
	// Ensure both pinned commits are fetched and reachable
	for (const sha of [DULWICH_BASE_COMMIT, DULWICH_REF_COMMIT]) {
		try {
			run("git", ["-C", repoDir, "cat-file", "-e", `${sha}^{commit}`], { capture: true });
		} catch {
			run("git", ["-C", repoDir, "fetch", "origin", sha]);
		}
	}

	// Deterministic stratified 80/20 split of test modules from reference commit
	if (FORCE || !existsSync(splitPath)) {
		const rawTree = run("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", DULWICH_REF_COMMIT, "tests"], {
			capture: true,
		});
		const allTestTreeFiles = rawTree
			.split("\n")
			.map((s) => s.trim())
			.filter(Boolean)
			.sort();
		// Exclude tests/contrib/test_swift_smoke.py because it calls gevent.monkey.patch_all() at import time,
		// poisoning sockets/subprocesses across the entire pytest runner.
		const testModules = allTestTreeFiles.filter(
			(f) => /(?:^|\/)test_[^/]+\.py$/.test(f) && f !== "tests/contrib/test_swift_smoke.py",
		);
		const supportFiles = allTestTreeFiles.filter((f) => !/(?:^|\/)test_[^/]+\.py$/.test(f));

		// Deterministic hash-bucketed 20% held-out stratified by directory
		const byDir = new Map();
		for (const f of testModules) {
			const d = dirname(f);
			if (!byDir.has(d)) byDir.set(d, []);
			byDir.get(d).push(f);
		}
		const publicTestFiles = [];
		const heldOutTestFiles = [];
		for (const [, files] of [...byDir.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			const ranked = [...files].sort((a, b) => {
				const ha = createHash("sha256").update(`commit0-dulwich-split:${a}`).digest("hex");
				const hb = createHash("sha256").update(`commit0-dulwich-split:${b}`).digest("hex");
				return ha.localeCompare(hb);
			});
			const heldCount = Math.max(1, Math.round(ranked.length * 0.2));
			for (let i = 0; i < ranked.length; i++) {
				if (i < heldCount && ranked.length >= 2) heldOutTestFiles.push(ranked[i]);
				else publicTestFiles.push(ranked[i]);
			}
		}
		publicTestFiles.sort();
		heldOutTestFiles.sort();
		writeFileSync(
			splitPath,
			JSON.stringify(
				{
					instanceId: "commit-0/dulwich",
					baseCommit: DULWICH_BASE_COMMIT,
					referenceCommit: DULWICH_REF_COMMIT,
					supportFiles,
					publicTestFiles,
					heldOutTestFiles,
					totalTestModules: testModules.length,
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
		console.log(
			`  Generated stratified 80/20 split: ${publicTestFiles.length} public / ${heldOutTestFiles.length} held-out test modules (+ ${supportFiles.length} test support files)`,
		);
	}

	// Build reusable offline Python 3.10 image for dulwich tests
	let hasImage = false;
	try {
		run("docker", ["image", "inspect", DULWICH_IMAGE], { capture: true });
		hasImage = true;
	} catch {
		hasImage = false;
	}
	if (FORCE || !hasImage) {
		const buildCtx = join(baseDir, "_docker_build");
		rmSync(buildCtx, { recursive: true, force: true });
		mkdirSync(buildCtx, { recursive: true });
		// Extract reference repo pyproject/setup to pre-install exact build & dev deps into the image
		const refTar = join(buildCtx, "ref.tar");
		execFileSync("git", ["-C", repoDir, "archive", "--format=tar", "-o", refTar, DULWICH_REF_COMMIT]);
		const dockerfile = [
			"FROM python:3.10-slim",
			"ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1",
			"RUN apt-get update && apt-get install -y --no-install-recommends \\",
			"    git gcc g++ make pkg-config libgpgme-dev libgpg-error-dev libssl-dev ca-certificates \\",
			"    && rm -rf /var/lib/apt/lists/*",
			"RUN pip install --no-cache-dir --upgrade pip 'setuptools>=17.1' wheel pytest pytest-timeout \\",
			"    gevent geventhttpclient urllib3 paramiko gpg || \\",
			"    pip install --no-cache-dir --upgrade pip 'setuptools>=17.1' wheel pytest pytest-timeout gevent geventhttpclient urllib3 paramiko",
			"COPY ref.tar /tmp/ref.tar",
			"RUN mkdir -p /tmp/ref_src && tar -xf /tmp/ref.tar -C /tmp/ref_src \\",
			"    && (pip install --no-cache-dir -e '/tmp/ref_src[dev]' || pip install --no-cache-dir -e /tmp/ref_src) \\",
			"    && pip uninstall -y dulwich || true \\",
			"    && rm -rf /tmp/ref_src /tmp/ref.tar",
			"WORKDIR /workspace",
		].join("\n") + "\n";
		writeFileSync(join(buildCtx, "Dockerfile"), dockerfile, "utf8");
		run("docker", ["build", "-t", DULWICH_IMAGE, buildCtx], { timeout: 900_000 });
		rmSync(buildCtx, { recursive: true, force: true });
	} else {
		console.log(`  Docker image already built: ${DULWICH_IMAGE}`);
	}

	writeFileSync(
		manifestPath,
		JSON.stringify(
			{
				instanceId: "commit-0/dulwich",
				repoUrl: DULWICH_REPO_URL,
				baseCommit: DULWICH_BASE_COMMIT,
				referenceCommit: DULWICH_REF_COMMIT,
				dockerImage: DULWICH_IMAGE,
				splitPath,
				stagedAt: new Date().toISOString(),
			},
			null,
			2,
		) + "\n",
		"utf8",
	);
	console.log(`  Staged Commit0 dulwich -> ${baseDir}`);
}

function dockerPullSafe(img, platform) {
	const args = ["pull", ...(platform ? ["--platform", platform] : []), img];
	console.log(`  $ docker ${args.join(" ")}`);
	const res = spawnSync("docker", args, { encoding: "utf8", timeout: 900_000, stdio: "inherit" });
	if (res.status === 0) return;
	// macOS Colima fallback when ~/.docker/config.json points to stale docker-credential-desktop
	const hostRes = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], {
		encoding: "utf8",
		timeout: 5_000,
	});
	const endpoint = hostRes.status === 0 ? hostRes.stdout.trim() : process.env.DOCKER_HOST;
	const cleanCfg = mkdtempSync(join(tmpdir(), "onepiece-docker-cfg-"));
	try {
		const retry = spawnSync("docker", args, {
			encoding: "utf8",
			timeout: 900_000,
			stdio: "inherit",
			env: { ...process.env, DOCKER_CONFIG: cleanCfg, ...(endpoint ? { DOCKER_HOST: endpoint } : {}) },
		});
		if (retry.status !== 0) {
			throw new Error(`docker pull failed for ${img} (exit=${retry.status})`);
		}
	} finally {
		rmSync(cleanCfg, { recursive: true, force: true });
	}
}

function setupProgramBenchLua() {
	console.log(`\n=== [3/3] Staging ProgramBench ${PROGRAMBENCH_LUA_ID} ===`);
	const baseDir = join(DATASETS_ROOT, "programbench-lua");
	const pbRepoDir = join(baseDir, "programbench-repo");
	const manifestPath = join(baseDir, "manifest.json");
	mkdirSync(baseDir, { recursive: true });

	if (FORCE || !existsSync(join(pbRepoDir, ".git"))) {
		rmSync(pbRepoDir, { recursive: true, force: true });
		run("git", ["clone", "--depth", "1", PROGRAMBENCH_REPO_URL, pbRepoDir]);
	}
	run("uv", ["sync"], { cwd: pbRepoDir });

	// Pre-download hidden behavioral test blobs from HuggingFace programbench/ProgramBench-Tests
	console.log(`  Syncing test blobs for ${PROGRAMBENCH_LUA_ID}...`);
	run("uv", ["run", "programbench", "blob", "sync", PROGRAMBENCH_LUA_ID], {
		cwd: pbRepoDir,
		env: { HF_HUB_DISABLE_XET: "1" },
	});

	// Pull official linux/amd64 cleanroom & eval Docker images
	for (const img of [PROGRAMBENCH_LUA_CLEANROOM_IMAGE, PROGRAMBENCH_LUA_EVAL_IMAGE]) {
		let exists = false;
		try {
			run("docker", ["image", "inspect", img], { capture: true });
			exists = true;
		} catch {
			exists = false;
		}
		if (FORCE || !exists) {
			try {
				dockerPullSafe(img, "linux/amd64");
			} catch (err) {
				console.warn(`  Warning: could not pull ${img}: ${err instanceof Error ? err.message : String(err)}`);
			}
		} else {
			console.log(`  Docker image already present: ${img}`);
		}
	}

	// Inspect starter /workspace files inside the cleanroom image for quick manifest verification
	let workspaceEntries = [];
	try {
		const out = run(
			"docker",
			["run", "--rm", "--platform", "linux/amd64", "--network", "none", PROGRAMBENCH_LUA_CLEANROOM_IMAGE, "bash", "-lc", "ls -la /workspace"],
			{ capture: true, timeout: 60_000 },
		);
		workspaceEntries = out.split("\n").map((s) => s.trim()).filter(Boolean);
	} catch (err) {
		console.warn(`  Warning: could not inspect /workspace in ${PROGRAMBENCH_LUA_CLEANROOM_IMAGE}: ${err instanceof Error ? err.message : String(err)}`);
	}

	// Clone pinned upstream Lua reference commit strictly for calibration-only `buildReferenceArtifact`
	// (NEVER copied into agent workspaces; sealed in hiddenDir / external dataset dir).
	const refSrcDir = join(baseDir, "reference_src");
	if (FORCE || !existsSync(join(refSrcDir, "lua.c"))) {
		rmSync(refSrcDir, { recursive: true, force: true });
		mkdirSync(refSrcDir, { recursive: true });
		const tmpLua = join(baseDir, "_lua_ref_clone");
		rmSync(tmpLua, { recursive: true, force: true });
		run("git", ["clone", "--no-checkout", "https://github.com/lua/lua.git", tmpLua]);
		run("git", ["-C", tmpLua, "checkout", "c6b484823806e08e1756b1a6066a3ace6f080fae"]);
		const refTar = join(baseDir, "_lua_ref.tar");
		execFileSync("git", ["-C", tmpLua, "archive", "--format=tar", "-o", refTar, "c6b484823806e08e1756b1a6066a3ace6f080fae"]);
		execFileSync("tar", ["-xf", refTar, "-C", refSrcDir]);
		rmSync(refTar, { force: true });
		rmSync(tmpLua, { recursive: true, force: true });
	}

	writeFileSync(
		manifestPath,
		JSON.stringify(
			{
				instanceId: PROGRAMBENCH_LUA_ID,
				programbenchRepoDir: pbRepoDir,
				referenceSrcDir: refSrcDir,
				cleanroomImage: PROGRAMBENCH_LUA_CLEANROOM_IMAGE,
				evalImage: PROGRAMBENCH_LUA_EVAL_IMAGE,
				platform: "linux/amd64",
				workspaceEntries,
				stagedAt: new Date().toISOString(),
			},
			null,
			2,
		) + "\n",
		"utf8",
	);
	console.log(`  Staged ProgramBench ${PROGRAMBENCH_LUA_ID} -> ${baseDir}`);
}

mkdirSync(DATASETS_ROOT, { recursive: true });
if (requested.has("cpython")) setupCpython();
if (requested.has("dulwich")) setupDulwich();
if (requested.has("lua")) setupProgramBenchLua();
console.log("\nDone staging requested swarm eval datasets.");
