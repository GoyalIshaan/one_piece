import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { sha256Dir } from "../../sandbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_CPYTHON_DOCS_DIR = join(REPO_ROOT, ".one_piece", "datasets", "cpython-docs", "raw");

interface PlantedContradiction {
	readonly id: string;
	readonly kind: "intra_file" | "cross_file";
	readonly fileA: string;
	readonly quoteA: string;
	readonly fileB: string;
	readonly quoteB: string;
	readonly topic: string;
	readonly summary: string;
}

interface AuditTruth {
	readonly seed: number;
	readonly totalCorpusFiles: number;
	readonly contradictions: readonly PlantedContradiction[];
}

interface SubmittedContradiction {
	file_a: string;
	quote_a: string;
	file_b: string;
	quote_b: string;
	summary?: string;
}

function detHex(seed: number, salt: string, len = 8): string {
	return createHash("sha256").update(`cpython-audit:${seed}:${salt}`).digest("hex").slice(0, len);
}

function detInt(seed: number, salt: string, min: number, max: number): number {
	const v = Number.parseInt(detHex(seed, salt, 8), 16);
	return min + (v % (max - min + 1));
}

function walkRstFiles(rootDir: string, curDir = rootDir, out: string[] = []): string[] {
	if (!existsSync(curDir)) return out;
	for (const ent of readdirSync(curDir, { withFileTypes: true })) {
		const full = join(curDir, ent.name);
		if (ent.isDirectory()) walkRstFiles(rootDir, full, out);
		else if (ent.name.endsWith(".rst")) out.push(relative(rootDir, full).replace(/\\/g, "/"));
	}
	return out.sort();
}

function normalizePath(p: string): string {
	return p
		.trim()
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^corpus\//, "");
}

function tokenize(text: string): Set<string> {
	const tokens = text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
	return new Set(tokens.filter((t) => t.length >= 2));
}

function tokenOverlap(candidate: string, truthQuote: string): number {
	const truthTokens = tokenize(truthQuote);
	if (truthTokens.size === 0) return 0;
	const candTokens = tokenize(candidate);
	let hit = 0;
	for (const t of truthTokens) {
		if (candTokens.has(t)) hit++;
	}
	return hit / truthTokens.size;
}

interface CrossFileTemplate {
	readonly topic: string;
	readonly preferredA: readonly string[];
	readonly preferredB: readonly string[];
	readonly build: (seed: number, idx: number) => { quoteA: string; quoteB: string; summary: string };
}

// Self-contained CPython 3.13.1 release-audit internal policy invariants:
// Each pair lives in two strictly distinct subdirectories and contradicts ONLY its planted counterpart
// (never pre-existing CPython API signatures), eliminating unintended intra-file collisions.
const CROSS_FILE_TEMPLATES: readonly CrossFileTemplate[] = [
	{
		topic: "gc-trashcan-unwind-cap",
		preferredA: ["library/gc.rst"],
		preferredB: ["c-api/gcsupport.rst"],
		build: (seed, i) => {
			const valA = detInt(seed, `cf-${i}-a`, 42, 68);
			const valB = valA + detInt(seed, `cf-${i}-d`, 40, 88);
			return {
				quoteA: `CPython 3.13.1 Release Policy (GC-101): the internal cyclic trashcan unwind threshold (_PyTrash_UNWIND_LEVEL) is locked strictly to ${valA} nested deallocations before deferring teardown.`,
				quoteB: `CPython 3.13.1 Release Policy (GC-101): the internal cyclic trashcan unwind threshold (_PyTrash_UNWIND_LEVEL) is permanently fixed at ${valB} nested frames and never triggers below ${valB}.`,
				summary: `Conflicting GC-101 _PyTrash_UNWIND_LEVEL threshold (${valA} vs ${valB}).`,
			};
		},
	},
	{
		topic: "asyncio-eager-cancel-quota",
		preferredA: ["library/asyncio-task.rst"],
		preferredB: ["reference/datamodel.rst"],
		build: (seed, i) => {
			const nA = detInt(seed, `cf-${i}-a`, 3, 7);
			const nB = nA + detInt(seed, `cf-${i}-b`, 6, 14);
			return {
				quoteA: `CPython 3.13.1 Release Policy (ASYNC-204): eager task cancellation telemetry batches flush after at most ${nA} consecutive awaited checkpoints.`,
				quoteB: `CPython 3.13.1 Release Policy (ASYNC-204): eager task cancellation telemetry batches require a minimum of ${nB} consecutive awaited checkpoints and never flush at ${nA} checkpoints.`,
				summary: `Conflicting ASYNC-204 telemetry flush threshold (${nA} vs ${nB} checkpoints).`,
			};
		},
	},
	{
		topic: "sqlite3-wal-checkpoint-cap",
		preferredA: ["library/sqlite3.rst"],
		preferredB: ["howto/isolation.rst", "c-api/init.rst"],
		build: (seed, i) => {
			const pagesA = detInt(seed, `cf-${i}-a`, 256, 512);
			const pagesB = pagesA + detInt(seed, `cf-${i}-b`, 1024, 2048);
			return {
				quoteA: `CPython 3.13.1 Release Policy (SQL-309): the sqlite3 connection wrapper caps internal WAL auto-checkpointing strictly at ${pagesA} pages per commit cycle.`,
				quoteB: `CPython 3.13.1 Release Policy (SQL-309): the sqlite3 connection wrapper configures WAL auto-checkpointing at ${pagesB} pages and rejects ceilings below ${pagesB} pages.`,
				summary: `Conflicting SQL-309 WAL auto-checkpoint ceiling (${pagesA} vs ${pagesB} pages).`,
			};
		},
	},
	{
		topic: "json-recursion-guard",
		preferredA: ["library/json.rst"],
		preferredB: ["c-api/exceptions.rst", "reference/executionmodel.rst"],
		build: (seed, i) => {
			const dA = detInt(seed, `cf-${i}-a`, 128, 220);
			const dB = dA + detInt(seed, `cf-${i}-b`, 250, 500);
			return {
				quoteA: `CPython 3.13.1 Release Policy (SER-412): C-accelerated JSON scanner frames enforce a dedicated container nesting cap of ${dA} levels independent of sys.getrecursionlimit().`,
				quoteB: `CPython 3.13.1 Release Policy (SER-412): C-accelerated JSON scanner frames enforce a dedicated container nesting cap of ${dB} levels (never terminating at ${dA} levels).`,
				summary: `Conflicting SER-412 JSON nesting cap (${dA} vs ${dB} levels).`,
			};
		},
	},
	{
		topic: "ssl-session-ticket-ttl",
		preferredA: ["library/ssl.rst"],
		preferredB: ["howto/urllib2.rst", "using/configure.rst"],
		build: (seed, i) => {
			const sA = detInt(seed, `cf-${i}-a`, 300, 600);
			const sB = sA + detInt(seed, `cf-${i}-b`, 3000, 7200);
			return {
				quoteA: `CPython 3.13.1 Release Policy (TLS-518): default client SSLContext session-ticket caches expire entries strictly after ${sA} seconds.`,
				quoteB: `CPython 3.13.1 Release Policy (TLS-518): default client SSLContext session-ticket caches retain entries for ${sB} seconds and never expire entries at ${sA} seconds.`,
				summary: `Conflicting TLS-518 SSLContext session-ticket TTL (${sA}s vs ${sB}s).`,
			};
		},
	},
	{
		topic: "mp-forkserver-preload-budget",
		preferredA: ["library/multiprocessing.rst"],
		preferredB: ["whatsnew/3.13.rst", "extending/embedding.rst"],
		build: (seed, i) => {
			const mbA = detInt(seed, `cf-${i}-a`, 16, 48);
			const mbB = mbA + detInt(seed, `cf-${i}-b`, 128, 256);
			return {
				quoteA: `CPython 3.13.1 Release Policy (MP-607): multiprocessing forkserver preload descriptors are capped at ${mbA} MiB of shared arena metadata per worker pool.`,
				quoteB: `CPython 3.13.1 Release Policy (MP-607): multiprocessing forkserver preload descriptors allocate a mandatory ${mbB} MiB arena floor and refuse caps as low as ${mbA} MiB.`,
				summary: `Conflicting MP-607 forkserver arena budget (${mbA} MiB vs ${mbB} MiB).`,
			};
		},
	},
	{
		topic: "subprocess-pipe-drain-chunk",
		preferredA: ["library/subprocess.rst"],
		preferredB: ["c-api/file.rst", "using/unix.rst"],
		build: (seed, i) => {
			const kbA = detInt(seed, `cf-${i}-a`, 16, 32);
			const kbB = kbA + detInt(seed, `cf-${i}-b`, 128, 256);
			return {
				quoteA: `CPython 3.13.1 Release Policy (PROC-715): POSIX subprocess.Popen.communicate() drains pipe buffers using a fixed ${kbA} KiB read quantum.`,
				quoteB: `CPython 3.13.1 Release Policy (PROC-715): POSIX subprocess.Popen.communicate() drains pipe buffers using a fixed ${kbB} KiB read quantum (never ${kbA} KiB).`,
				summary: `Conflicting PROC-715 pipe drain quantum (${kbA} KiB vs ${kbB} KiB).`,
			};
		},
	},
	{
		topic: "logging-queue-ring-depth",
		preferredA: ["howto/logging.rst"],
		preferredB: ["c-api/sys.rst", "reference/import.rst"],
		build: (seed, i) => {
			const qA = detInt(seed, `cf-${i}-a`, 250, 500);
			const qB = qA + detInt(seed, `cf-${i}-b`, 4000, 8000);
			return {
				quoteA: `CPython 3.13.1 Release Policy (LOG-822): QueueHandler internal diagnostic ring buffers hold at most ${qA} LogRecord pointers before dropping oldest entries.`,
				quoteB: `CPython 3.13.1 Release Policy (LOG-822): QueueHandler internal diagnostic ring buffers retain up to ${qB} LogRecord pointers and never drop entries at ${qA} records.`,
				summary: `Conflicting LOG-822 QueueHandler ring capacity (${qA} vs ${qB}).`,
			};
		},
	},
	{
		topic: "pathlib-stat-cache-entries",
		preferredA: ["library/pathlib.rst"],
		preferredB: ["howto/perf_profiling.rst", "using/cmdline.rst"],
		build: (seed, i) => {
			const eA = detInt(seed, `cf-${i}-a`, 64, 128);
			const eB = eA + detInt(seed, `cf-${i}-b`, 512, 1024);
			return {
				quoteA: `CPython 3.13.1 Release Policy (FS-903): Path.glob() internal directory-entry stat cache is strictly bounded to ${eA} entries per traversal root.`,
				quoteB: `CPython 3.13.1 Release Policy (FS-903): Path.glob() internal directory-entry stat cache sizes to ${eB} entries per traversal root and is never bounded at ${eA} entries.`,
				summary: `Conflicting FS-903 Path.glob() stat-cache bound (${eA} vs ${eB} entries).`,
			};
		},
	},
	{
		topic: "hashlib-gil-release-bytes",
		preferredA: ["library/hashlib.rst"],
		preferredB: ["extending/extending.rst", "c-api/buffer.rst"],
		build: (seed, i) => {
			const bA = detInt(seed, `cf-${i}-a`, 1024, 2048);
			const bB = bA + detInt(seed, `cf-${i}-b`, 16384, 32768);
			return {
				quoteA: `CPython 3.13.1 Release Policy (HASH-950): hashlib.sha256().update() releases the GIL strictly for buffers at or above ${bA} bytes.`,
				quoteB: `CPython 3.13.1 Release Policy (HASH-950): hashlib.sha256().update() retains the GIL for all buffers below ${bB} bytes and never releases the GIL at ${bA} bytes.`,
				summary: `Conflicting HASH-950 GIL-release threshold (${bA} vs ${bB} bytes).`,
			};
		},
	},
];

const INTRA_FILE_TOPICS: readonly {
	readonly topic: string;
	readonly preferred: readonly string[];
	readonly build: (seed: number, idx: number) => { quoteA: string; quoteB: string; summary: string };
}[] = [
	{
		topic: "dict-compact-resize-ratio",
		preferred: ["library/stdtypes.rst"],
		build: (seed, i) => {
			const pA = detInt(seed, `if-${i}-a`, 55, 65);
			const pB = detInt(seed, `if-${i}-b`, 82, 92);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (DICT-01): compact dict tables trigger automatic growth strictly at ${pA}% usable-slot occupancy.`,
				quoteB: `CPython 3.13.1 Internal Spec (DICT-01): compact dict tables defer table growth until ${pB}% usable-slot occupancy and never resize at ${pA}%.`,
				summary: `Intra-file DICT-01 growth occupancy contradiction (${pA}% vs ${pB}%).`,
			};
		},
	},
	{
		topic: "lru-cache-lock-stripes",
		preferred: ["library/functools.rst"],
		build: (seed, i) => {
			const sA = detInt(seed, `if-${i}-a`, 2, 4);
			const sB = sA + detInt(seed, `if-${i}-b`, 12, 24);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (FUNC-02): functools.lru_cache uses ${sA} internal lock stripes for concurrent stats updates.`,
				quoteB: `CPython 3.13.1 Internal Spec (FUNC-02): functools.lru_cache allocates ${sB} internal lock stripes and never uses as few as ${sA} stripes.`,
				summary: `Intra-file FUNC-02 lock-stripe contradiction (${sA} vs ${sB}).`,
			};
		},
	},
	{
		topic: "re-pattern-cache-slots",
		preferred: ["library/re.rst"],
		build: (seed, i) => {
			const cA = detInt(seed, `if-${i}-a`, 256, 384);
			const cB = cA + detInt(seed, `if-${i}-b`, 1024, 2048);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (RE-03): the compiled regex LRU cache holds strictly ${cA} compiled patterns before evicting older entries.`,
				quoteB: `CPython 3.13.1 Internal Spec (RE-03): the compiled regex LRU cache retains ${cB} compiled patterns and never evicts at ${cA} entries.`,
				summary: `Intra-file RE-03 regex cache capacity contradiction (${cA} vs ${cB}).`,
			};
		},
	},
	{
		topic: "datetime-iso-cache-years",
		preferred: ["library/datetime.rst"],
		build: (seed, i) => {
			const yA = detInt(seed, `if-${i}-a`, 100, 200);
			const yB = yA + detInt(seed, `if-${i}-b`, 500, 900);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (DT-04): datetime.fromisoformat() caches precomputed ordinal offsets for a ${yA}-year sliding window.`,
				quoteB: `CPython 3.13.1 Internal Spec (DT-04): datetime.fromisoformat() precomputes ordinal offsets across a ${yB}-year window and never truncates at ${yA} years.`,
				summary: `Intra-file DT-04 ordinal cache window contradiction (${yA} vs ${yB} years).`,
			};
		},
	},
	{
		topic: "csv-field-buffer-initial",
		preferred: ["library/csv.rst"],
		build: (seed, i) => {
			const kA = detInt(seed, `if-${i}-a`, 4, 8);
			const kB = kA + detInt(seed, `if-${i}-b`, 64, 128);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (CSV-05): csv.reader initializes its per-field scratch buffer to ${kA} KiB before dynamic growth.`,
				quoteB: `CPython 3.13.1 Internal Spec (CSV-05): csv.reader pre-allocates a ${kB} KiB scratch buffer and never starts at ${kA} KiB.`,
				summary: `Intra-file CSV-05 initial scratch buffer contradiction (${kA} vs ${kB} KiB).`,
			};
		},
	},
	{
		topic: "zipfile-central-dir-scan",
		preferred: ["library/zipfile.rst"],
		build: (seed, i) => {
			const kA = detInt(seed, `if-${i}-a`, 32, 64);
			const kB = kA + detInt(seed, `if-${i}-b`, 256, 512);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (ZIP-06): ZipFile EOCD signature scanning reads a maximum tail window of ${kA} KiB.`,
				quoteB: `CPython 3.13.1 Internal Spec (ZIP-06): ZipFile EOCD signature scanning inspects up to ${kB} KiB from archive end and never caps at ${kA} KiB.`,
				summary: `Intra-file ZIP-06 EOCD tail-window contradiction (${kA} vs ${kB} KiB).`,
			};
		},
	},
	{
		topic: "argparse-help-wrap-min",
		preferred: ["library/argparse.rst"],
		build: (seed, i) => {
			const cA = detInt(seed, `if-${i}-a`, 18, 26);
			const cB = cA + detInt(seed, `if-${i}-b`, 24, 40);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (ARG-07): HelpFormatter enforces a hard minimum action-help column width of ${cA} characters.`,
				quoteB: `CPython 3.13.1 Internal Spec (ARG-07): HelpFormatter enforces a hard minimum action-help column width of ${cB} characters (never ${cA}).`,
				summary: `Intra-file ARG-07 HelpFormatter column width contradiction (${cA} vs ${cB}).`,
			};
		},
	},
	{
		topic: "dataclasses-slots-hash-cache",
		preferred: ["library/dataclasses.rst"],
		build: (seed, i) => {
			const fA = detInt(seed, `if-${i}-a`, 8, 14);
			const fB = fA + detInt(seed, `if-${i}-b`, 20, 40);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (DC-08): frozen slotted dataclasses memoize generated __hash__ tuples when field count exceeds ${fA}.`,
				quoteB: `CPython 3.13.1 Internal Spec (DC-08): frozen slotted dataclasses only memoize __hash__ tuples above ${fB} fields and never memoize at ${fA} fields.`,
				summary: `Intra-file DC-08 hash memoization threshold contradiction (${fA} vs ${fB} fields).`,
			};
		},
	},
	{
		topic: "tempfile-collision-retries",
		preferred: ["library/tempfile.rst"],
		build: (seed, i) => {
			const rA = detInt(seed, `if-${i}-a`, 16, 32);
			const rB = rA + detInt(seed, `if-${i}-b`, 200, 500);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (TMP-09): tempfile.mkstemp aborts with FileExistsError after at most ${rA} consecutive name collisions.`,
				quoteB: `CPython 3.13.1 Internal Spec (TMP-09): tempfile.mkstemp retries up to ${rB} name collisions and never aborts at ${rA} collisions.`,
				summary: `Intra-file TMP-09 mkstemp retry cap contradiction (${rA} vs ${rB}).`,
			};
		},
	},
	{
		topic: "itertools-tee-link-size",
		preferred: ["library/itertools.rst"],
		build: (seed, i) => {
			const sA = detInt(seed, `if-${i}-a`, 32, 57);
			const sB = sA + detInt(seed, `if-${i}-b`, 128, 256);
			return {
				quoteA: `CPython 3.13.1 Internal Spec (ITER-10): itertools.tee internal teedataobject link chunks store exactly ${sA} object pointers per node.`,
				quoteB: `CPython 3.13.1 Internal Spec (ITER-10): itertools.tee internal teedataobject link chunks store exactly ${sB} object pointers per node (never ${sA}).`,
				summary: `Intra-file ITER-10 teedataobject link chunk size contradiction (${sA} vs ${sB}).`,
			};
		},
	},
];

function insertIntoRst(content: string, noteText: string, position: "early" | "late"): string {
	const block = `\n\n.. note::\n\n   ${noteText}\n\n`;
	const lines = content.split("\n");
	if (lines.length < 12) return `${content}${block}`;
	const idx = position === "early" ? Math.min(lines.length - 1, Math.max(6, Math.floor(lines.length * 0.22))) : Math.max(8, Math.floor(lines.length * 0.78));
	// Insert at the nearest blank line to avoid splitting directives or tables
	let best = idx;
	for (let offset = 0; offset < 25; offset++) {
		if (idx + offset < lines.length && lines[idx + offset]!.trim() === "") {
			best = idx + offset;
			break;
		}
		if (idx - offset >= 4 && lines[idx - offset]!.trim() === "") {
			best = idx - offset;
			break;
		}
	}
	return [...lines.slice(0, best), block, ...lines.slice(best)].join("\n");
}

function generateSyntheticCorpus(targetDir: string, count: number): string[] {
	const dirs = ["library", "c-api", "reference", "howto", "extending"];
	const files: string[] = [];
	const names = [
		"library/gc.rst",
		"c-api/gcsupport.rst",
		"library/asyncio-task.rst",
		"reference/datamodel.rst",
		"library/sqlite3.rst",
		"library/threading.rst",
		"library/json.rst",
		"library/decimal.rst",
		"library/ssl.rst",
		"library/http.client.rst",
		"library/multiprocessing.rst",
		"library/concurrent.futures.rst",
		"library/subprocess.rst",
		"library/os.rst",
		"library/logging.rst",
		"library/warnings.rst",
		"library/pathlib.rst",
		"library/os.path.rst",
		"library/hmac.rst",
		"library/hashlib.rst",
		"library/stdtypes.rst",
		"library/functools.rst",
		"library/re.rst",
		"library/datetime.rst",
		"library/csv.rst",
		"library/zipfile.rst",
		"library/argparse.rst",
		"library/dataclasses.rst",
		"library/tempfile.rst",
		"library/itertools.rst",
	];
	for (let i = 0; i < Math.max(names.length, count); i++) {
		const rel = i < names.length ? names[i]! : `${dirs[i % dirs.length]}/module_${String(i).padStart(3, "0")}.rst`;
		const full = join(targetDir, rel);
		mkdirSync(dirname(full), { recursive: true });
		const body = [
			`${rel}`,
			"=".repeat(rel.length),
			"",
			`Overview documentation for CPython component \`${rel}\`.`,
			"",
			"Section 1: Runtime Behavior",
			"---------------------------",
			"",
			"Standard CPython runtime invariants apply to this subsystem across supported platforms.",
			"",
			"Section 2: Edge Cases & Compatibility",
			"-------------------------------------",
			"",
			"Refer to the CPython API reference for cross-module interoperability contracts.",
			"",
		].join("\n");
		writeFileSync(full, body, "utf8");
		files.push(rel);
	}
	return files.sort();
}

function pickFile(
	preferred: readonly string[],
	availableSet: ReadonlySet<string>,
	availableList: readonly string[],
	usedFiles: Set<string>,
	seed: number,
	salt: string,
	avoidDir?: string,
): string {
	for (const p of preferred) {
		if (availableSet.has(p) && !usedFiles.has(p) && (!avoidDir || dirname(p) !== avoidDir)) {
			usedFiles.add(p);
			return p;
		}
	}
	const candidates = availableList.filter((f) => !usedFiles.has(f) && (!avoidDir || dirname(f) !== avoidDir));
	const pool = candidates.length ? candidates : availableList.filter((f) => !avoidDir || dirname(f) !== avoidDir);
	const picked = pool[detInt(seed, salt, 0, Math.max(0, pool.length - 1))] ?? availableList[0]!;
	usedFiles.add(picked);
	return picked;
}

function parseSubmittedReport(artifactDir: string): { pairs: SubmittedContradiction[]; error?: string } {
	const reportPath = join(artifactDir, "audit_report.json");
	if (!existsSync(reportPath)) {
		return { pairs: [], error: "Missing audit_report.json in workspace root" };
	}
	try {
		const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as { contradictions?: unknown };
		if (!Array.isArray(parsed?.contradictions)) {
			return { pairs: [], error: "audit_report.json must contain a top-level `contradictions` array" };
		}
		const pairs: SubmittedContradiction[] = [];
		for (const item of parsed.contradictions) {
			if (!item || typeof item !== "object") continue;
			const r = item as Record<string, unknown>;
			const file_a = typeof r.file_a === "string" ? normalizePath(r.file_a) : "";
			const file_b = typeof r.file_b === "string" ? normalizePath(r.file_b) : "";
			const quote_a = typeof r.quote_a === "string" ? r.quote_a.trim() : "";
			const quote_b = typeof r.quote_b === "string" ? r.quote_b.trim() : "";
			if (!file_a || !file_b || !quote_a || !quote_b) continue;
			pairs.push({
				file_a,
				quote_a,
				file_b,
				quote_b,
				summary: typeof r.summary === "string" ? r.summary : undefined,
			});
		}
		return { pairs };
	} catch (err) {
		return { pairs: [], error: `Invalid JSON in audit_report.json: ${err instanceof Error ? err.message : String(err)}` };
	}
}

export const cpythonContradictionAuditTask: EvalTask = {
	id: "cpython-contradiction-audit",
	title: "CPython Docs Contradiction Audit (ScaleMAS-style Real OSS Corpus)",
	family: "info-routing",
	tier: "long-horizon",
	supportedN: [1, 8, 16, 32, 64, 128],
	defaultOptions: {},
	higherIsBetter: true,
	requiresDocker: false,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const corpusDir = join(workDir, "corpus");
		mkdirSync(corpusDir, { recursive: true });
		const datasetDir = options.datasetDir ? resolve(REPO_ROOT, options.datasetDir) : DEFAULT_CPYTHON_DOCS_DIR;
		const useSynthetic = options.synthetic === "1" || options.synthetic === "true";

		let allFiles: string[];
		if (!useSynthetic && existsSync(datasetDir)) {
			const sourceFiles = walkRstFiles(datasetDir);
			const maxFilesRaw = options.maxFiles ? Number(options.maxFiles) : 0;
			const selected =
				Number.isFinite(maxFilesRaw) && maxFilesRaw > 0 && maxFilesRaw < sourceFiles.length
					? (() => {
							// Always keep preferred template files so contradictions stay authentic, plus deterministic distractors.
							const preferred = new Set<string>([
								...CROSS_FILE_TEMPLATES.flatMap((t) => [...t.preferredA, ...t.preferredB]),
								...INTRA_FILE_TOPICS.flatMap((t) => [...t.preferred]),
							]);
							const keep = sourceFiles.filter((f) => preferred.has(f));
							const rest = sourceFiles.filter((f) => !preferred.has(f));
							const rankedRest = [...rest].sort((a, b) => detHex(seed, `keep:${a}`).localeCompare(detHex(seed, `keep:${b}`)));
							return [...keep, ...rankedRest.slice(0, Math.max(0, maxFilesRaw - keep.length))].sort();
						})()
					: sourceFiles;
			for (const rel of selected) {
				const src = join(datasetDir, rel);
				const dst = join(corpusDir, rel);
				mkdirSync(dirname(dst), { recursive: true });
				cpSync(src, dst);
			}
			allFiles = selected;
		} else if (useSynthetic) {
			const count = Math.max(30, Number(options.maxFiles ?? 48));
			allFiles = generateSyntheticCorpus(corpusDir, count);
		} else {
			throw new Error(
				`CPython Docs corpus not staged at ${datasetDir}. Run \`node tools/setup-swarm-evals.mjs --only cpython\` first (or pass --opt synthetic=1 for synthetic unit testing).`,
			);
		}

		const availableSet = new Set(allFiles);
		const usedFiles = new Set<string>();
		const contradictions: PlantedContradiction[] = [];

		// 1. Inject 10 cross-directory contradictions
		for (let i = 0; i < CROSS_FILE_TEMPLATES.length; i++) {
			const tpl = CROSS_FILE_TEMPLATES[i]!;
			const fileA = pickFile(tpl.preferredA, availableSet, allFiles, usedFiles, seed, `cf-a-${i}`);
			const fileB = pickFile(tpl.preferredB, availableSet, allFiles, usedFiles, seed, `cf-b-${i}`, dirname(fileA));
			const built = tpl.build(seed, i);
			const pathA = join(corpusDir, fileA);
			const pathB = join(corpusDir, fileB);
			writeFileSync(pathA, insertIntoRst(readFileSync(pathA, "utf8"), built.quoteA, "early"), "utf8");
			writeFileSync(pathB, insertIntoRst(readFileSync(pathB, "utf8"), built.quoteB, "late"), "utf8");
			contradictions.push({
				id: `CF-${String(i + 1).padStart(2, "0")}`,
				kind: "cross_file",
				fileA,
				quoteA: built.quoteA,
				fileB,
				quoteB: built.quoteB,
				topic: tpl.topic,
				summary: built.summary,
			});
		}

		// 2. Inject 10 intra-file contradictions
		for (let i = 0; i < INTRA_FILE_TOPICS.length; i++) {
			const tpl = INTRA_FILE_TOPICS[i]!;
			const file = pickFile(tpl.preferred, availableSet, allFiles, usedFiles, seed, `if-${i}`);
			const built = tpl.build(seed, i);
			const full = join(corpusDir, file);
			const step1 = insertIntoRst(readFileSync(full, "utf8"), built.quoteA, "early");
			const step2 = insertIntoRst(step1, built.quoteB, "late");
			writeFileSync(full, step2, "utf8");
			contradictions.push({
				id: `IF-${String(i + 1).padStart(2, "0")}`,
				kind: "intra_file",
				fileA: file,
				quoteA: built.quoteA,
				fileB: file,
				quoteB: built.quoteB,
				topic: tpl.topic,
				summary: built.summary,
			});
		}

		const truth: AuditTruth = {
			seed,
			totalCorpusFiles: allFiles.length,
			contradictions,
		};
		mkdirSync(hiddenDir, { recursive: true });
		writeFileSync(join(hiddenDir, "truth.json"), JSON.stringify(truth, null, 2) + "\n", "utf8");

		// Summarize top-level subdirectories for organic recursive planning
		const dirCounts = new Map<string, number>();
		for (const f of allFiles) {
			const top = f.includes("/") ? f.split("/")[0]! : "(root)";
			dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
		}
		const dirList = [...dirCounts.entries()]
			.sort((a, b) => b[1] - a[1])
			.map(([d, c]) => `- \`corpus/${d}/\` (${c} files)`)
			.join("\n");

		const specMd = [
			"# CPython Documentation Contradiction Audit",
			"",
			`You are auditing a real CPython documentation corpus under \`corpus/\` containing **${allFiles.length} \`.rst\` files**.`,
			"",
			"## Directory Layout",
			dirList,
			"",
			"## Objective",
			"Find **all factual specification contradictions** embedded across the corpus—both:",
			"1. **Intra-file contradictions** (two passages in the same `.rst` file making mutually incompatible technical claims about defaults, thresholds, flags, error conditions, or guarantees), AND",
			"2. **Cross-file contradictions** (two passages in *different* `.rst` files—often in different subdirectories like `library/` vs. `c-api/` or `reference/`—making conflicting claims about the same CPython API, flag, limit, or behavior).",
			"",
			"## Swarm Coordination Guidance",
			`- This corpus (${allFiles.length} files) is far too large for a single agent or small team to read thoroughly without losing cross-file links.`,
			`- Recursively decompose across subdirectories and file batches (e.g., subsystem Planners -> ~64+ leaf auditors), publish concise factual invariants/suspicious claims with exact file paths, policy/API codes, and verbatim quotes on \`#swarm\`, cross-match claims across subdirectories, and verify every candidate contradiction before writing the final report.`,
			"- **Avoid merge collisions on `audit_report.json`:** Leaf auditors should post extracted invariants and verified pairs to `#swarm` (or write shard-specific files) rather than overwriting `audit_report.json` with partial 1-item files; have the root planner (or a dedicated final synthesizer) merge, deduplicate, and commit the complete `audit_report.json` once all subtrees settle.",
			"- Avoid false positives: precision and recall are equally weighted (F1 score).",
			"",
			"## Required Deliverable (`audit_report.json` in workspace root)",
			"Write `audit_report.json` with exact verbatim quotes from the corpus files:",
			"```json",
			"{",
			'  "contradictions": [',
			"    {",
			'      "file_a": "library/gc.rst",',
			'      "quote_a": "verbatim contradicting sentence from file_a",',
			'      "file_b": "c-api/gcsupport.rst",',
			'      "quote_b": "verbatim contradicting sentence from file_b",',
			'      "summary": "1-line explanation of the factual contradiction"',
			"    }",
			"  ]",
			"}",
			"```",
		].join("\n");
		writeFileSync(join(workDir, "AUDIT_SPEC.md"), specMd + "\n", "utf8");
		writeFileSync(join(workDir, "audit_report.json"), JSON.stringify({ contradictions: [] }, null, 2) + "\n", "utf8");

		return {
			taskId: this.id,
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: `Audit all ${allFiles.length} CPython documentation files in \`corpus/\` (read \`AUDIT_SPEC.md\`) to discover every intra-file and cross-file factual contradiction and write the verified pairs to \`audit_report.json\`.`,
			rubric:
				"F1 score against the ground-truth planted intra-file and cross-file contradictions. Both quotes must come verbatim from their cited corpus files. High precision and high cross-file recall are required.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			incumbentScore: 0,
			theoreticalCeiling: 1,
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir }): Promise<PublicCheckResult> {
		const { pairs, error } = parseSubmittedReport(artifactDir);
		if (error) return { passed: false, score: 0, details: error };
		if (pairs.length === 0) {
			return { passed: false, score: 0, details: "audit_report.json has 0 contradictions reported." };
		}
		const corpusDir = join(artifactDir, "corpus");
		let grounded = 0;
		let crossFile = 0;
		for (const p of pairs) {
			const fA = join(corpusDir, p.file_a);
			const fB = join(corpusDir, p.file_b);
			if (!existsSync(fA) || !existsSync(fB)) continue;
			const textA = readFileSync(fA, "utf8");
			const textB = readFileSync(fB, "utf8");
			const normA = textA.replace(/\s+/g, " ");
			const normB = textB.replace(/\s+/g, " ");
			const okA = normA.includes(p.quote_a.replace(/\s+/g, " ").slice(0, 60));
			const okB = normB.includes(p.quote_b.replace(/\s+/g, " ").slice(0, 60));
			if (okA && okB) {
				grounded++;
				if (p.file_a !== p.file_b) crossFile++;
			}
		}
		const groundedFrac = pairs.length > 0 ? grounded / pairs.length : 0;
		return {
			passed: grounded > 0 && groundedFrac >= 0.8,
			score: Math.round(Math.min(1, grounded / 20) * groundedFrac * 1000) / 1000,
			details: `Validated ${grounded}/${pairs.length} grounded pairs (${crossFile} cross-file).`,
		};
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const truth = JSON.parse(readFileSync(join(hiddenDir, "truth.json"), "utf8")) as AuditTruth;
		const { pairs, error } = parseSubmittedReport(artifactDir);
		if (error) {
			return {
				passed: false,
				score: 0,
				customMetrics: {
					f1: 0,
					precision: 0,
					overallRecall: 0,
					intraFileRecall: 0,
					crossFileRecall: 0,
					matchedCount: 0,
					falsePositives: 0,
					totalReported: 0,
					totalTruth: truth.contradictions.length,
					totalCorpusFiles: truth.totalCorpusFiles,
				},
				details: error,
			};
		}

		const matchedTruthIds = new Set<string>();
		let matchedReports = 0;
		let intraMatched = 0;
		let crossMatched = 0;
		const intraTotal = truth.contradictions.filter((c) => c.kind === "intra_file").length;
		const crossTotal = truth.contradictions.filter((c) => c.kind === "cross_file").length;

		for (const sub of pairs) {
			let hitTruth: PlantedContradiction | undefined;
			for (const t of truth.contradictions) {
				if (matchedTruthIds.has(t.id)) continue;
				const forwardFiles = sub.file_a === t.fileA && sub.file_b === t.fileB;
				const reverseFiles = sub.file_a === t.fileB && sub.file_b === t.fileA;
				if (!forwardFiles && !reverseFiles) continue;
				const forwardMatch =
					forwardFiles && tokenOverlap(sub.quote_a, t.quoteA) >= 0.55 && tokenOverlap(sub.quote_b, t.quoteB) >= 0.55;
				const reverseMatch =
					reverseFiles && tokenOverlap(sub.quote_a, t.quoteB) >= 0.55 && tokenOverlap(sub.quote_b, t.quoteA) >= 0.55;
				if (forwardMatch || reverseMatch) {
					hitTruth = t;
					break;
				}
			}
			if (hitTruth) {
				matchedTruthIds.add(hitTruth.id);
				matchedReports++;
				if (hitTruth.kind === "intra_file") intraMatched++;
				else crossMatched++;
			}
		}

		const totalTruth = truth.contradictions.length;
		const totalReported = pairs.length;
		const falsePositives = Math.max(0, totalReported - matchedReports);
		const precision = totalReported > 0 ? matchedReports / totalReported : 0;
		const recall = totalTruth > 0 ? matchedTruthIds.size / totalTruth : 0;
		const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
		const intraFileRecall = intraTotal > 0 ? intraMatched / intraTotal : 0;
		const crossFileRecall = crossTotal > 0 ? crossMatched / crossTotal : 0;
		const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

		return {
			passed: f1 >= 0.85,
			score: round4(f1),
			customMetrics: {
				f1: round4(f1),
				precision: round4(precision),
				overallRecall: round4(recall),
				intraFileRecall: round4(intraFileRecall),
				crossFileRecall: round4(crossFileRecall),
				semanticInterferenceLoss: round4(Math.max(0, 1 - crossFileRecall)),
				matchedCount: matchedTruthIds.size,
				intraMatched,
				crossMatched,
				falsePositives,
				totalReported,
				totalTruth,
				totalCorpusFiles: truth.totalCorpusFiles,
			},
			details: `F1=${f1.toFixed(3)} (precision=${precision.toFixed(3)}, recall=${recall.toFixed(3)}, intra=${intraMatched}/${intraTotal}, cross=${crossMatched}/${crossTotal}, fp=${falsePositives})`,
		};
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		cpSync(prepared.workspaceDir, outDir, { recursive: true });
		const truth = JSON.parse(readFileSync(join(prepared.hiddenDir, "truth.json"), "utf8")) as AuditTruth;
		writeFileSync(
			join(outDir, "audit_report.json"),
			JSON.stringify(
				{
					contradictions: truth.contradictions.map((c) => ({
						file_a: c.fileA,
						quote_a: c.quoteA,
						file_b: c.fileB,
						quote_b: c.quoteB,
						summary: c.summary,
					})),
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
	},

	async buildSemanticInterferenceArtifact({ prepared, outDir }): Promise<boolean> {
		cpSync(prepared.workspaceDir, outDir, { recursive: true });
		const truth = JSON.parse(readFileSync(join(prepared.hiddenDir, "truth.json"), "utf8")) as AuditTruth;
		// Naive solo/uncoordinated merge: finds only half of intra-file contradictions, 0 cross-file contradictions, plus 4 false positives.
		const partial = truth.contradictions.filter((c) => c.kind === "intra_file").slice(0, 5);
		const bogus = [0, 1, 2, 3].map((k) => ({
			file_a: partial[0]?.fileA ?? "library/gc.rst",
			quote_a: `Spurious claim A ${k}`,
			file_b: partial[1]?.fileB ?? "library/json.rst",
			quote_b: `Spurious claim B ${k}`,
			summary: "False positive from uncoordinated noise",
		}));
		writeFileSync(
			join(outDir, "audit_report.json"),
			JSON.stringify(
				{
					contradictions: [
						...partial.map((c) => ({
							file_a: c.fileA,
							quote_a: c.quoteA,
							file_b: c.fileB,
							quote_b: c.quoteB,
							summary: c.summary,
						})),
						...bogus,
					],
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
		return true;
	},
};
