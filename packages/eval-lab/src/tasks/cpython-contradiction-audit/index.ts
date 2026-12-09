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

interface ConsistentDecoyTemplate {
	readonly topic: string;
	readonly preferredA: readonly string[];
	readonly preferredB: readonly string[];
	readonly build: (seed: number, idx: number) => { quoteA: string; quoteB: string };
}

// Self-contained CPython documentation contradictions written in natural Sphinx prose:
// - No shared prefix, no policy/spec codes, no "(never X)" contrast tells.
// - Each cross-file pair lives in two strictly distinct subdirectories and contradicts ONLY its
//   planted counterpart (never pre-existing CPython API signatures).
// - Several pairs use mismatched units (minutes vs. seconds, KiB vs. bytes, MiB vs. KiB) so simple
//   string/regex matching cannot link them without actually reading and comparing claims.
const CROSS_FILE_TEMPLATES: readonly CrossFileTemplate[] = [
	{
		topic: "gc-trashcan-unwind-cap",
		preferredA: ["library/gc.rst"],
		preferredB: ["c-api/gcsupport.rst"],
		build: (seed, i) => {
			const valA = detInt(seed, `cf-${i}-a`, 42, 68);
			const valB = valA + detInt(seed, `cf-${i}-d`, 40, 88);
			return {
				quoteA: `When deeply nested container chains are finalized, the cyclic trashcan defers teardown once recursive deallocation depth reaches ${valA} frames.`,
				quoteB: `Extension types using the cyclic trashcan macros unwind inline until recursive teardown exceeds ${valB} nested deallocations before enqueueing objects onto the deferred list.`,
				summary: `Conflicting cyclic trashcan deferred teardown depth (${valA} vs ${valB} frames).`,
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
				quoteA: `Eager task cancellation telemetry batches are flushed to the event loop hook after at most ${nA} consecutive awaited checkpoints.`,
				quoteB: `Coroutine cancellation diagnostics buffer at least ${nB} consecutive await points before emitting an eager-cancellation telemetry flush to the running loop.`,
				summary: `Conflicting eager task cancellation telemetry flush cadence (${nA} vs ${nB} checkpoints).`,
			};
		},
	},
	{
		topic: "sqlite3-wal-checkpoint-cap",
		preferredA: ["library/sqlite3.rst"],
		preferredB: ["c-api/init.rst", "using/configure.rst"],
		build: (seed, i) => {
			const pagesA = detInt(seed, `cf-${i}-a`, 256, 512);
			const pagesB = pagesA + detInt(seed, `cf-${i}-b`, 1024, 2048);
			return {
				quoteA: `Connections opened in WAL journal mode trigger an automatic passive checkpoint through the sqlite3 wrapper as soon as ${pagesA} dirty pages accumulate.`,
				quoteB: `The embedded sqlite3 runtime initializes its automatic WAL checkpoint watermark at ${pagesB} pages per commit cycle and leaves smaller WAL journals uncheckpointed.`,
				summary: `Conflicting sqlite3 WAL auto-checkpoint page watermark (${pagesA} vs ${pagesB} pages).`,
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
				quoteA: `The C-accelerated JSON decoder enforces a dedicated container nesting guard of ${dA} levels, independent of the Python frame limit.`,
				quoteB: `Recursive container decoding inside the C JSON scanner permits up to ${dB} nested objects or arrays before raising RecursionError.`,
				summary: `Conflicting C JSON scanner container nesting guard (${dA} vs ${dB} levels).`,
			};
		},
	},
	{
		topic: "ssl-session-ticket-ttl",
		preferredA: ["library/ssl.rst"],
		preferredB: ["howto/urllib2.rst", "using/configure.rst"],
		build: (seed, i) => {
			const minA = detInt(seed, `cf-${i}-a`, 5, 9);
			const secB = minA * 60 + detInt(seed, `cf-${i}-b`, 1800, 3600);
			return {
				quoteA: `Default client SSLContext instances expire cached TLS session tickets after ${minA} minutes of wall-clock age.`,
				quoteB: `Client HTTPS sessions initialized from a default SSLContext retain cached session tickets for ${secB} seconds before forcing a full handshake.`,
				summary: `Conflicting default SSLContext session-ticket TTL (${minA} minutes = ${minA * 60}s vs ${secB}s).`,
			};
		},
	},
	{
		topic: "mp-forkserver-preload-budget",
		preferredA: ["library/multiprocessing.rst"],
		preferredB: ["whatsnew/3.13.rst", "extending/embedding.rst"],
		build: (seed, i) => {
			const mbA = detInt(seed, `cf-${i}-a`, 16, 40);
			const kbB = (mbA + detInt(seed, `cf-${i}-b`, 96, 192)) * 1024;
			return {
				quoteA: `Forkserver preload descriptors cap shared arena metadata at ${mbA} MiB per worker pool before spilling descriptor tables.`,
				quoteB: `When preloading modules in forkserver mode, each worker pool reserves a fixed ${kbB} KiB floor of shared arena metadata for preload descriptors.`,
				summary: `Conflicting forkserver preload arena metadata budget (${mbA} MiB = ${mbA * 1024} KiB vs ${kbB} KiB).`,
			};
		},
	},
	{
		topic: "subprocess-pipe-drain-chunk",
		preferredA: ["library/subprocess.rst"],
		preferredB: ["c-api/file.rst", "using/unix.rst"],
		build: (seed, i) => {
			const kbA = detInt(seed, `cf-${i}-a`, 16, 32);
			const bytesB = (kbA + detInt(seed, `cf-${i}-b`, 96, 192)) * 1024;
			return {
				quoteA: `On POSIX platforms, Popen.communicate() drains child stdout and stderr pipes in fixed ${kbA} KiB read slices.`,
				quoteB: `POSIX pipe draining during subprocess.Popen.communicate() issues non-blocking reads of ${bytesB} bytes per selector readiness cycle.`,
				summary: `Conflicting POSIX Popen.communicate() pipe drain read quantum (${kbA} KiB = ${kbA * 1024} bytes vs ${bytesB} bytes).`,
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
				quoteA: `QueueHandler's internal diagnostic ring buffer retains at most ${qA} LogRecord references before evicting the oldest record.`,
				quoteB: `Internal diagnostic telemetry in logging.handlers.QueueHandler buffers up to ${qB} LogRecord pointers before overwriting earlier entries.`,
				summary: `Conflicting QueueHandler diagnostic ring capacity (${qA} vs ${qB} records).`,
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
				quoteA: `During recursive traversal, Path.glob() bounds its internal directory-entry stat cache to ${eA} entries per root directory.`,
				quoteB: `Filesystem walks driven by pathlib.Path.glob() size the per-root directory-entry stat cache to ${eB} cached entries.`,
				summary: `Conflicting Path.glob() stat-cache bound (${eA} vs ${eB} entries).`,
			};
		},
	},
	{
		topic: "hashlib-gil-release-bytes",
		preferredA: ["library/hashlib.rst"],
		preferredB: ["extending/extending.rst", "c-api/buffer.rst"],
		build: (seed, i) => {
			const kbA = detInt(seed, `cf-${i}-a`, 2, 6);
			const bytesB = (kbA + detInt(seed, `cf-${i}-b`, 24, 48)) * 1024;
			return {
				quoteA: `Calls to hashlib.sha256().update() release the GIL once the supplied buffer reaches ${kbA} KiB or larger.`,
				quoteB: `The OpenSSL-backed SHA-256 update path holds the GIL for every buffer smaller than ${bytesB} bytes before allowing concurrent Python threads to run.`,
				summary: `Conflicting hashlib.sha256().update() GIL-release threshold (${kbA} KiB = ${kbA * 1024} bytes vs ${bytesB} bytes).`,
			};
		},
	},
	{
		topic: "io-buffered-readahead-cap",
		preferredA: ["library/io.rst"],
		preferredB: ["c-api/memory.rst", "extending/extending.rst"],
		build: (seed, i) => {
			const kbA = detInt(seed, `cf-${i}-a`, 32, 64);
			const kbB = kbA + detInt(seed, `cf-${i}-b`, 192, 384);
			return {
				quoteA: `Sequential reads on io.BufferedReader cap speculative readahead prefetching at ${kbA} KiB beyond the active cursor.`,
				quoteB: `The C buffered stream layer allows speculative readahead on BufferedReader objects to grow to ${kbB} KiB ahead of the consumer position.`,
				summary: `Conflicting io.BufferedReader speculative readahead cap (${kbA} KiB vs ${kbB} KiB).`,
			};
		},
	},
	{
		topic: "socket-ancillary-cmsg-limit",
		preferredA: ["library/socket.rst"],
		preferredB: ["howto/sockets.rst", "using/unix.rst"],
		build: (seed, i) => {
			const nA = detInt(seed, `cf-${i}-a`, 8, 16);
			const nB = nA + detInt(seed, `cf-${i}-b`, 48, 96);
			return {
				quoteA: `socket.recvmsg() allocates room for at most ${nA} ancillary control-message headers per datagram unless an explicit ancillary size is supplied.`,
				quoteB: `Default ancillary control-message decoding in recvmsg() accepts up to ${nB} control headers per received datagram before truncating with MSG_CTRUNC.`,
				summary: `Conflicting socket.recvmsg() default ancillary control-message header cap (${nA} vs ${nB} headers).`,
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
				quoteA: `Compact mapping tables trigger automatic resizing once usable-slot occupancy reaches ${pA}%.`,
				quoteB: `To minimize reallocation churn, compact dict tables defer table expansion until usable-slot occupancy crosses ${pB}%.`,
				summary: `Intra-file compact dict growth occupancy contradiction (${pA}% vs ${pB}%).`,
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
				quoteA: `Concurrent statistics updates in functools.lru_cache are partitioned across ${sA} internal lock stripes.`,
				quoteB: `Under multithreaded load, lru_cache maintains ${sB} internal lock stripes to reduce contention on hit/miss counters.`,
				summary: `Intra-file functools.lru_cache lock-stripe contradiction (${sA} vs ${sB} stripes).`,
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
				quoteA: `The module-level compiled regex LRU cache holds up to ${cA} compiled pattern entries before evicting the least recently used entry.`,
				quoteB: `Regular expression compilation caches up to ${cB} distinct pattern objects in memory before LRU eviction begins.`,
				summary: `Intra-file compiled regex cache capacity contradiction (${cA} vs ${cB} entries).`,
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
				quoteA: `Fast-path ISO parsing in datetime.fromisoformat() caches precomputed ordinal offsets across a ${yA}-year sliding window.`,
				quoteB: `Ordinal offset lookup tables used by fromisoformat() span ${yB} consecutive calendar years before falling back to full calculation.`,
				summary: `Intra-file datetime.fromisoformat() ordinal cache window contradiction (${yA} vs ${yB} years).`,
			};
		},
	},
	{
		topic: "csv-field-buffer-initial",
		preferred: ["library/csv.rst"],
		build: (seed, i) => {
			const kA = detInt(seed, `if-${i}-a`, 4, 8);
			const bytesB = (kA + detInt(seed, `if-${i}-b`, 64, 128)) * 1024;
			return {
				quoteA: `Each csv.reader instance initializes its per-field scratch buffer to ${kA} KiB before growing dynamically.`,
				quoteB: `When constructed, a CSV reader pre-allocates a ${bytesB}-byte initial scratch buffer for assembling parsed fields.`,
				summary: `Intra-file csv.reader initial scratch buffer contradiction (${kA} KiB = ${kA * 1024} bytes vs ${bytesB} bytes).`,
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
				quoteA: `End-of-central-directory signature scanning in ZipFile inspects at most the final ${kA} KiB of an archive.`,
				quoteB: `When locating the ZIP EOCD record in archives with trailing comments, ZipFile scans up to ${kB} KiB backwards from EOF.`,
				summary: `Intra-file ZipFile EOCD tail-window contradiction (${kA} vs ${kB} KiB).`,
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
				quoteA: `HelpFormatter enforces a hard floor of ${cA} characters for the wrapped action-help column width.`,
				quoteB: `Even on narrow terminals, argparse's HelpFormatter refuses to shrink the action-help text column below ${cB} characters.`,
				summary: `Intra-file HelpFormatter minimum column width contradiction (${cA} vs ${cB} chars).`,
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
				quoteA: `Frozen slotted dataclasses memoize their generated __hash__ tuple once a class defines more than ${fA} fields.`,
				quoteB: `Hash-tuple memoization for frozen classes with slots=True activates only when the field count exceeds ${fB}.`,
				summary: `Intra-file frozen slotted dataclass hash memoization threshold contradiction (${fA} vs ${fB} fields).`,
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
				quoteA: `tempfile.mkstemp() aborts with FileExistsError after encountering ${rA} consecutive filename collisions.`,
				quoteB: `Under heavy directory contention, mkstemp() retries candidate filenames up to ${rB} collisions before raising FileExistsError.`,
				summary: `Intra-file tempfile.mkstemp() collision retry cap contradiction (${rA} vs ${rB} collisions).`,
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
				quoteA: `Internal teedataobject link nodes backing itertools.tee store ${sA} object pointers per block.`,
				quoteB: `Each linked buffer chunk allocated by itertools.tee holds ${sB} cached item pointers per teedataobject node.`,
				summary: `Intra-file itertools.tee teedataobject link size contradiction (${sA} vs ${sB} pointers).`,
			};
		},
	},
];

// Consistent cross-file decoys: factually compatible pairs (unit-equivalent values or distinct
// parameters in the same domain) that MUST NOT be reported as contradictions.
const CONSISTENT_DECOY_TEMPLATES: readonly ConsistentDecoyTemplate[] = [
	{
		topic: "decoy-zlib-staging-equivalent",
		preferredA: ["library/zlib.rst"],
		preferredB: ["howto/unicode.rst"],
		build: (seed, i) => {
			const kib = detInt(seed, `dec-${i}`, 32, 96);
			return {
				quoteA: `Streaming zlib decompression allocates a ${kib} KiB staging buffer for incremental output slices.`,
				quoteB: `Incremental codec pipelines backed by zlib stage decoded output chunks in ${kib * 1024}-byte blocks.`,
			};
		},
	},
	{
		topic: "decoy-http-keepalive-equivalent",
		preferredA: ["library/http.client.rst"],
		preferredB: ["howto/functional.rst"],
		build: (seed, i) => {
			const mins = detInt(seed, `dec-${i}`, 2, 4);
			return {
				quoteA: `Idle HTTPConnection keep-alive sockets are eligible for pool eviction after ${mins} minutes without traffic.`,
				quoteB: `Persistent client connections managed by http.client close cleanly once ${mins * 60} seconds of inactivity elapse.`,
			};
		},
	},
	{
		topic: "decoy-tarfile-pax-equivalent",
		preferredA: ["library/tarfile.rst"],
		preferredB: ["reference/expressions.rst"],
		build: (seed, i) => {
			const mib = detInt(seed, `dec-${i}`, 2, 5);
			return {
				quoteA: `TarFile caps parsed PAX extended-header scratch buffers at ${mib} MiB per archive member.`,
				quoteB: `Extended PAX metadata blocks read from POSIX tar streams are bounded to ${mib * 1024} KiB per member entry.`,
			};
		},
	},
	{
		topic: "decoy-pickle-frame-equivalent",
		preferredA: ["library/pickle.rst"],
		preferredB: ["reference/simple_stmts.rst"],
		build: (seed, i) => {
			const kib = detInt(seed, `dec-${i}`, 48, 80);
			return {
				quoteA: `Protocol 5 picklers flush buffered frame headers every ${kib} KiB of serialized payload.`,
				quoteB: `Framed pickle streams commit accumulated serialization chunks in ${kib * 1024}-byte framing intervals.`,
			};
		},
	},
	{
		topic: "decoy-futures-distinct-executors",
		preferredA: ["library/concurrent.futures.rst"],
		preferredB: ["reference/compound_stmts.rst"],
		build: (seed, i) => {
			const sA = detInt(seed, `dec-${i}-a`, 25, 35);
			const sB = detInt(seed, `dec-${i}-b`, 45, 65);
			return {
				quoteA: `ThreadPoolExecutor runs its idle worker-thread reaper every ${sA} seconds when queues are quiescent.`,
				quoteB: `ProcessPoolExecutor manager heartbeat probes verify child worker liveness every ${sB} seconds.`,
			};
		},
	},
	{
		topic: "decoy-urllib-distinct-mechanisms",
		preferredA: ["library/urllib.request.rst"],
		preferredB: ["howto/argparse.rst"],
		build: (seed, i) => {
			const rA = detInt(seed, `dec-${i}-a`, 8, 12);
			const rB = detInt(seed, `dec-${i}-b`, 2, 4);
			return {
				quoteA: `HTTPRedirectHandler permits up to ${rA} consecutive 302 redirect hops before raising HTTPError.`,
				quoteB: `HTTPS proxy CONNECT tunnel setup retries transient 503 gateway responses at most ${rB} times.`,
			};
		},
	},
];

// Single-file benign implementation notes injected into unrelated corpus files on full runs so
// neither numeric-regex scans nor Sphinx directive greps can isolate planted contradictions.
// IMPORTANT: Every filler note MUST name its own unique module stem (never reusing a shared
// subsystem name across two files) so two fillers can never form an unintended contradiction.
function stemOfRst(relPath: string): string {
	const base = relPath.split("/").pop() ?? relPath;
	return base.replace(/\.rst$/i, "");
}

function buildFillerDecoySentence(seed: number, idx: number, moduleStem: string): string {
	const n = detInt(seed, `filler-n-${idx}-${moduleStem}`, 16, 512);
	const variant = detInt(seed, `filler-v-${idx}-${moduleStem}`, 0, 3);
	if (variant === 0) {
		return `The internal ${moduleStem} subsystem reserves ${n} initial descriptor slots per interpreter state before growing geometrically.`;
	}
	if (variant === 1) {
		return `Diagnostic snapshots collected for ${moduleStem} retain the ${n} most recent internal trace entries for post-mortem inspection.`;
	}
	if (variant === 2) {
		return `By default, ${moduleStem} flushes accumulated internal telemetry counters every ${n} operations to keep memory overhead bounded.`;
	}
	return `When running with default interpreter flags, ${moduleStem} bounds its transient internal scratch allocations to ${n} KiB.`;
}

function insertIntoRst(
	content: string,
	noteText: string,
	position: "early" | "late",
	seed: number,
	salt: string,
): string {
	const styleIdx = detInt(seed, `style:${salt}`, 0, 2);
	const block =
		styleIdx === 0
			? `\n\n${noteText}\n\n`
			: styleIdx === 1
				? `\n\n.. impl-detail::\n\n   ${noteText}\n\n`
				: `\n\n.. note::\n\n   ${noteText}\n\n`;
	const lines = content.split("\n");
	if (lines.length < 12) return `${content}${block}`;
	const frac =
		position === "early"
			? detInt(seed, `pos:${salt}`, 14, 42) / 100
			: detInt(seed, `pos:${salt}`, 56, 86) / 100;
	const idx =
		position === "early"
			? Math.min(lines.length - 1, Math.max(6, Math.floor(lines.length * frac)))
			: Math.max(8, Math.floor(lines.length * frac));
	// Prefer a blank line followed by a top-level (non-indented) line so we do not break directives/code blocks.
	const isCleanSplit = (i: number): boolean => {
		if (i < 4 || i >= lines.length) return false;
		if (lines[i]!.trim() !== "") return false;
		const next = lines[i + 1];
		if (next !== undefined && next.length > 0 && /^\s/.test(next)) return false;
		return true;
	};
	let best = idx;
	let found = false;
	for (let offset = 0; offset < 40; offset++) {
		if (isCleanSplit(idx + offset)) {
			best = idx + offset;
			found = true;
			break;
		}
		if (isCleanSplit(idx - offset)) {
			best = idx - offset;
			found = true;
			break;
		}
	}
	if (!found) {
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
		"library/io.rst",
		"c-api/memory.rst",
		"library/socket.rst",
		"howto/sockets.rst",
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
			const count = Math.max(36, Number(options.maxFiles ?? 48));
			allFiles = generateSyntheticCorpus(corpusDir, count);
		} else {
			throw new Error(
				`CPython Docs corpus not staged at ${datasetDir}. Run \`node tools/setup-swarm-evals.mjs --only cpython\` first (or pass --opt synthetic=1 for synthetic unit testing).`,
			);
		}

		const availableSet = new Set(allFiles);
		const usedFiles = new Set<string>();
		const contradictions: PlantedContradiction[] = [];

		// 1. Inject cross-directory contradictions (natural Sphinx prose, varied container styles)
		for (let i = 0; i < CROSS_FILE_TEMPLATES.length; i++) {
			const tpl = CROSS_FILE_TEMPLATES[i]!;
			const fileA = pickFile(tpl.preferredA, availableSet, allFiles, usedFiles, seed, `cf-a-${i}`);
			const fileB = pickFile(tpl.preferredB, availableSet, allFiles, usedFiles, seed, `cf-b-${i}`, dirname(fileA));
			const built = tpl.build(seed, i);
			const pathA = join(corpusDir, fileA);
			const pathB = join(corpusDir, fileB);
			writeFileSync(pathA, insertIntoRst(readFileSync(pathA, "utf8"), built.quoteA, "early", seed, `cf-a-${i}`), "utf8");
			writeFileSync(pathB, insertIntoRst(readFileSync(pathB, "utf8"), built.quoteB, "late", seed, `cf-b-${i}`), "utf8");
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

		// 2. Inject intra-file contradictions (natural Sphinx prose, varied container styles)
		for (let i = 0; i < INTRA_FILE_TOPICS.length; i++) {
			const tpl = INTRA_FILE_TOPICS[i]!;
			const file = pickFile(tpl.preferred, availableSet, allFiles, usedFiles, seed, `if-${i}`);
			const built = tpl.build(seed, i);
			const full = join(corpusDir, file);
			const step1 = insertIntoRst(readFileSync(full, "utf8"), built.quoteA, "early", seed, `if-a-${i}`);
			const step2 = insertIntoRst(step1, built.quoteB, "late", seed, `if-b-${i}`);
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

		// 3. Inject consistent cross-file decoys (unit-equivalent & distinct-parameter pairs) into unused files
		for (let i = 0; i < CONSISTENT_DECOY_TEMPLATES.length; i++) {
			const remaining = allFiles.filter((f) => !usedFiles.has(f));
			if (remaining.length < 2) break;
			const tpl = CONSISTENT_DECOY_TEMPLATES[i]!;
			const fileA = pickFile(tpl.preferredA, availableSet, allFiles, usedFiles, seed, `dec-a-${i}`);
			const remainingOtherDir = allFiles.filter((f) => !usedFiles.has(f) && dirname(f) !== dirname(fileA));
			if (remainingOtherDir.length === 0) break;
			const fileB = pickFile(tpl.preferredB, availableSet, allFiles, usedFiles, seed, `dec-b-${i}`, dirname(fileA));
			const built = tpl.build(seed, i);
			const pathA = join(corpusDir, fileA);
			const pathB = join(corpusDir, fileB);
			writeFileSync(pathA, insertIntoRst(readFileSync(pathA, "utf8"), built.quoteA, "early", seed, `dec-a-${i}`), "utf8");
			writeFileSync(pathB, insertIntoRst(readFileSync(pathB, "utf8"), built.quoteB, "late", seed, `dec-b-${i}`), "utf8");
		}

		// 4. Inject benign single-file implementation notes across unrelated files on full corpora
		// Each filler uses a globally unique module stem (excluding stems already used by contradictions/decoys)
		// so two filler notes can never form an accidental cross-file contradiction.
		const usedStems = new Set<string>([...usedFiles].map((f) => stemOfRst(f).toLowerCase()));
		const unusedForFillers = allFiles
			.filter((f) => !usedFiles.has(f))
			.sort((a, b) => detHex(seed, `filler-ord:${a}`).localeCompare(detHex(seed, `filler-ord:${b}`)));
		const fillerTarget = allFiles.length >= 80 ? Math.min(48, unusedForFillers.length) : Math.min(6, unusedForFillers.length);
		let fillersInjected = 0;
		for (const file of unusedForFillers) {
			if (fillersInjected >= fillerTarget) break;
			if (file.startsWith("whatsnew/") || file.startsWith("deprecations/") || file.startsWith("tutorial/")) continue;
			const stem = stemOfRst(file);
			const normStem = stem.toLowerCase();
			if (
				usedStems.has(normStem) ||
				!/^[a-z][a-z0-9._-]{2,}$/i.test(stem) ||
				normStem === "index" ||
				normStem === "intro" ||
				normStem === "contents" ||
				normStem === "glossary" ||
				normStem === "about" ||
				normStem === "bugs" ||
				normStem === "copyright" ||
				normStem === "license"
			) {
				continue;
			}
			usedStems.add(normStem);
			usedFiles.add(file);
			const full = join(corpusDir, file);
			const sentence = buildFillerDecoySentence(seed, fillersInjected, stem);
			const pos: "early" | "late" = fillersInjected % 2 === 0 ? "early" : "late";
			writeFileSync(full, insertIntoRst(readFileSync(full, "utf8"), sentence, pos, seed, `filler-${fillersInjected}`), "utf8");
			fillersInjected++;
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
			"- Contradicting passages are written in natural CPython documentation prose (plain paragraphs, `.. note::`, or `.. impl-detail::` blocks) with **no special markers, tag prefixes, or policy codes**. Simple keyword greps will miss them or drown in benign documentation.",
			`- Recursively decompose across subdirectories and file batches (e.g., subsystem Planners -> leaf auditors), read files carefully, publish concrete subsystem invariants/limits/defaults with exact file paths and verbatim quotes on \`#swarm\`, cross-match claims across subdirectories, and verify every candidate contradiction before writing the final report.`,
			"- **Watch for false positives:** Equivalent quantities expressed in different units (e.g., `64 KiB` vs. `65536 bytes`, `2 minutes` vs. `120 seconds`) or thresholds belonging to *different* APIs/executors/mechanisms are NOT contradictions. Precision and recall are equally weighted (F1 score).",
			"- **Avoid merge collisions on `audit_report.json`:** Leaf auditors should post extracted invariants and verified pairs to `#swarm` (or write shard-specific files) rather than overwriting `audit_report.json` with partial 1-item files; have the root planner (or a dedicated final synthesizer) merge, deduplicate, and commit the complete `audit_report.json` once all subtrees settle.",
			"",
			"## Required Deliverable (`audit_report.json` in workspace root)",
			"Write `audit_report.json` with exact verbatim quotes from the corpus files:",
			"```json",
			"{",
			'  "contradictions": [',
			"    {",
			'      "file_a": "library/example_mod.rst",',
			'      "quote_a": "verbatim contradicting sentence from file_a",',
			'      "file_b": "c-api/example_api.rst",',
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
		const expectedTotal = CROSS_FILE_TEMPLATES.length + INTRA_FILE_TOPICS.length;
		const groundedFrac = pairs.length > 0 ? grounded / pairs.length : 0;
		return {
			passed: grounded > 0 && groundedFrac >= 0.8,
			score: Math.round(Math.min(1, grounded / expectedTotal) * groundedFrac * 1000) / 1000,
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
