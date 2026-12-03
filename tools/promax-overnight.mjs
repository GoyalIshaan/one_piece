#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DATASET_PATH = join(
	ROOT,
	".one_piece",
	"datasets",
	"swe-bench-promax",
	"repo",
	"data",
	"swe-bench-promax.json",
);
const EVAL_PATH = join(
	ROOT,
	".one_piece",
	"datasets",
	"swe-bench-promax",
	"repo",
	"data",
	"eval.json",
);

const DEFAULT_CONFIG_PATH = join(ROOT, "tools", "promax-run.config.json");

const { values } = parseArgs({
	options: {
		config: { type: "string" },
		out: { type: "string" },
		subsets: { type: "string", default: "all" },
		"subset-size": { type: "string" },
		ids: { type: "string" },
		concurrency: { type: "string" },
		drivers: { type: "string" },
		rungs: { type: "string" },
		topology: { type: "string" },
		n: { type: "string" },
		"decision-model": { type: "string" },
		"driver-concurrency": { type: "string" },
		"field-guide": { type: "boolean" },
		"no-field-guide": { type: "boolean" },
		uncapped: { type: "boolean" },
		"budget-mode": { type: "string", default: "active_runtime" },
		"active-ms": { type: "string" },
		"wall-ms": { type: "string" },
		"budget-tokens": { type: "string" },
		"eval-timeout-ms": { type: "string" },
		memory: { type: "string" },
		cpus: { type: "string" },
		"docker-context": { type: "string" },
		"keep-images": { type: "boolean" },
		redo: { type: "boolean", default: false },
	},
});

const CONFIG_PATH = values.config
	? resolve(ROOT, values.config)
	: existsSync(DEFAULT_CONFIG_PATH)
		? DEFAULT_CONFIG_PATH
		: undefined;
const RUN_CONFIG = CONFIG_PATH ? JSON.parse(readFileSync(CONFIG_PATH, "utf8")) : undefined;

const RESOLVED = {
	out: values.out ?? RUN_CONFIG?.out_dir ?? ".one_piece/promax-uncapped-run",
	subsetSize: Math.max(1, Number(values["subset-size"] ?? RUN_CONFIG?.schedule?.subset_size ?? 10)),
	concurrency: Math.max(1, Number(values.concurrency ?? RUN_CONFIG?.docker_and_grading?.instance_concurrency ?? 1)),
	routerConfigPath: values.drivers ? undefined : CONFIG_PATH,
	drivers: values.drivers ?? (RUN_CONFIG?.models ? RUN_CONFIG.models.map((m) => m.id).join(",") : "codex,claude-cli,gemini,grok-acp"),
	rungs: values.rungs ?? (Array.isArray(RUN_CONFIG?.swarm?.rungs) ? RUN_CONFIG.swarm.rungs.join(",") : "swarm"),
	topology: values.topology ?? RUN_CONFIG?.swarm?.topology ?? "adaptive",
	n: String(values.n ?? RUN_CONFIG?.swarm?.n ?? 4),
	decisionModel: values["decision-model"] ?? RUN_CONFIG?.swarm?.decision_model ?? "auto",
	driverConcurrency: values["driver-concurrency"] ?? RUN_CONFIG?.routing?.concurrency_mode ?? "physics",
	enableFieldGuide: values["no-field-guide"]
		? false
		: values["field-guide"]
			? true
			: (RUN_CONFIG?.swarm?.enable_field_guide ?? true),
	uncapped: values.uncapped ?? Boolean(RUN_CONFIG?.budgets?.uncapped ?? true),
	budgetMode: values["budget-mode"],
	budgetTokens: values["budget-tokens"] !== undefined
		? Number(values["budget-tokens"])
		: Number(RUN_CONFIG?.budgets?.tokens ?? 0),
	activeMs: values["active-ms"] !== undefined
		? (Number(values["active-ms"]) > 0 ? Number(values["active-ms"]) : null)
		: (RUN_CONFIG?.budgets?.active_ms ?? null),
	wallMs: values["wall-ms"] !== undefined
		? (Number(values["wall-ms"]) > 0 ? Number(values["wall-ms"]) : null)
		: (RUN_CONFIG?.budgets?.wall_ms ?? null),
	outerWatchdogMs: RUN_CONFIG?.budgets?.outer_watchdog_ms ?? null,
	evalTimeoutMs: Number(values["eval-timeout-ms"] ?? RUN_CONFIG?.docker_and_grading?.eval_timeout_ms ?? 1_200_000),
	memory: values.memory ?? RUN_CONFIG?.docker_and_grading?.container_memory ?? "6g",
	cpus: String(values.cpus ?? RUN_CONFIG?.docker_and_grading?.container_cpus ?? "4"),
	dockerContext: values["docker-context"] ?? RUN_CONFIG?.docker_and_grading?.docker_context ?? "colima",
	keepImages: values["keep-images"] ?? Boolean(RUN_CONFIG?.docker_and_grading?.keep_images ?? false),
};

const OUT_DIR = resolve(ROOT, RESOLVED.out);
if (!OUT_DIR.startsWith(join(ROOT, ".one_piece") + "/")) {
	throw new Error(`--out must be inside ${join(ROOT, ".one_piece")}/`);
}

const SUBSET_SIZE = RESOLVED.subsetSize;
const CONCURRENCY = RESOLVED.concurrency;

function gitHead(cwd) {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
}

function gitDirtyCount(cwd) {
	try {
		const out = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" }).trim();
		return out ? out.split("\n").length : 0;
	} catch {
		return -1;
	}
}

function buildStratifiedSubsets(instances, subsetSize) {
	const byLang = new Map();
	for (const inst of instances) {
		const lang = String(inst.language || "unknown").toLowerCase();
		if (!byLang.has(lang)) byLang.set(lang, []);
		byLang.get(lang).push(inst);
	}
	const langs = [...byLang.keys()].sort();
	for (const lang of langs) {
		byLang.get(lang).sort((a, b) => a.instance_id.localeCompare(b.instance_id));
	}
	const interleaved = [];
	let remaining = true;
	let idx = 0;
	while (remaining) {
		remaining = false;
		for (const lang of langs) {
			const arr = byLang.get(lang);
			if (idx < arr.length) {
				interleaved.push(arr[idx]);
				remaining = true;
			}
		}
		idx += 1;
	}
	const subsets = [];
	for (let i = 0; i < interleaved.length; i += subsetSize) {
		const slice = interleaved.slice(i, i + subsetSize);
		const num = subsets.length + 1;
		subsets.push({
			subset: num,
			label: `subset-${String(num).padStart(2, "0")}`,
			instanceIds: slice.map((x) => x.instance_id),
			languages: Object.fromEntries(
				langs
					.map((l) => [l, slice.filter((x) => String(x.language).toLowerCase() === l).length])
					.filter(([, c]) => c > 0),
			),
		});
	}
	return subsets;
}

function parseSubsetSpec(spec, totalSubsets) {
	if (!spec || spec === "all") {
		return Array.from({ length: totalSubsets }, (_, i) => i + 1);
	}
	const out = new Set();
	for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
		if (part.includes("..")) {
			const [a, b] = part.split("..").map(Number);
			for (let i = a; i <= b; i++) {
				if (i >= 1 && i <= totalSubsets) out.add(i);
			}
		} else {
			const n = Number(part);
			if (n >= 1 && n <= totalSubsets) out.add(n);
		}
	}
	return [...out].sort((a, b) => a - b);
}

function inspectTraceDb(dbPath) {
	const meta = {
		adaptiveDelegate: "",
		adaptiveRegime: "",
		firstWorkerLaunchMs: null,
		evalExecCalls: 0,
		evalExecErrors: 0,
		webSearchCalls: 0,
		externalNetShellCalls: 0,
		externalNetShellSucceeded: 0,
		evoLaunchCount: 0,
		evoAwaitCount: 0,
		evoNominateCount: 0,
		findingReportedCount: 0,
		quotaEvents: 0,
		zeroDiffStalls: 0,
		turnsWithMissingUsage: 0,
		totalModelCallsTrace: 0,
		jevDecisions: 0,
		spawnedEfforts: {},
		driverBreakdown: {},
	};
	if (!dbPath || !existsSync(dbPath)) return meta;
	let db;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const rows = db.prepare("SELECT ts, type, node_id, data FROM events ORDER BY seq ASC").all();
		let startTs = null;
		const pendingNetCallsByNode = new Map();
		const netShellRe = /\b(curl|wget|gh\s|git\s+(?:fetch|pull|clone|ls-remote)|urllib|http\.client|requests\.(?:get|post|request)|httpx|aiohttp)\b|https?:\/\//i;
		for (const row of rows) {
			const ts = Number(row.ts || 0);
			if (startTs === null && row.type === "run.started") startTs = ts;
			let data = {};
			try {
				data = row.data ? JSON.parse(row.data) : {};
			} catch {
				// ignore malformed JSON
			}
			if (row.type === "phase.changed") {
				const to = String(data.to || "");
				if (to.startsWith("adaptive:")) {
					meta.adaptiveDelegate = to.slice("adaptive:".length);
				}
				const reason = String(data.reason || "");
				const regMatch = /\[[^/]+\/([^\]]+)\]/.exec(reason);
				if (regMatch?.[1]) meta.adaptiveRegime = regMatch[1];
			}
			if (row.type === "topology.routed" || row.type === "adaptive.plan" || row.type === "topology.selected") {
				if (data.delegate) meta.adaptiveDelegate = String(data.delegate);
				if (data.regime) meta.adaptiveRegime = String(data.regime);
			}
			if ((row.type === "node.spawned" || row.type === "agent.spawned") && data.role === "worker") {
				if (meta.firstWorkerLaunchMs === null && startTs !== null) {
					meta.firstWorkerLaunchMs = Math.max(0, ts - startTs);
				}
			}
			if (row.type === "agent.spawned" && data.effort) {
				const ef = String(data.effort);
				meta.spawnedEfforts[ef] = (meta.spawnedEfforts[ef] || 0) + 1;
			}
			if (row.type === "decision.evaluated") {
				meta.jevDecisions += 1;
			}
			if (row.type === "tool.call" || row.type === "driver.tool_call") {
				const name = String(data.tool || data.name || "");
				const lowerName = name.toLowerCase();
				const preview = JSON.stringify(data).toLowerCase();
				if (preview.includes(".eval-exec")) meta.evalExecCalls += 1;
				if (lowerName.includes("web") && (lowerName.includes("search") || lowerName.includes("fetch"))) {
					meta.webSearchCalls += 1;
				}
				const isShellTool = lowerName === "run_terminal_command" || lowerName === "bash" || lowerName === "run_command" || lowerName === "shell";
				if (isShellTool && netShellRe.test(String(data.argsPreview || ""))) {
					meta.externalNetShellCalls += 1;
					const nodeKey = String(row.node_id || "");
					pendingNetCallsByNode.set(nodeKey, (pendingNetCallsByNode.get(nodeKey) || 0) + 1);
				}
				if (name === "evo_launch_family") meta.evoLaunchCount += 1;
				if (name === "evo_await") meta.evoAwaitCount += 1;
				if (name === "evo_nominate") meta.evoNominateCount += 1;
			}
			if (row.type === "tool.result" || row.type === "driver.tool_result") {
				const name = String(data.tool || data.name || "").toLowerCase();
				const preview = JSON.stringify(data).toLowerCase();
				if (preview.includes(".eval-exec") && data.isError) meta.evalExecErrors += 1;
				const isShellTool = name === "run_terminal_command" || name === "bash" || name === "run_command" || name === "shell";
				const nodeKey = String(row.node_id || "");
				const pending = pendingNetCallsByNode.get(nodeKey) || 0;
				if (isShellTool && pending > 0) {
					pendingNetCallsByNode.set(nodeKey, pending - 1);
					if (!data.isError) meta.externalNetShellSucceeded += 1;
				}
			}
			if (row.type === "finding.reported") meta.findingReportedCount += 1;
			if (String(row.type).includes("quota") || String(row.type).includes("cooldown")) meta.quotaEvents += 1;
			if (String(row.type).includes("stall") || (row.type === "worker.retry" && JSON.stringify(data).includes("zero"))) {
				meta.zeroDiffStalls += 1;
			}
			if (row.type === "model.call" || row.type === "agent.turn" || row.type === "turn.finished") {
				meta.totalModelCallsTrace += 1;
				const drv = String(data.driverId || data.driver || "unknown");
				meta.driverBreakdown[drv] = (meta.driverBreakdown[drv] || 0) + 1;
				const tok = Number(data.totalTokens ?? data.tokens ?? (Number(data.inputTokens || 0) + Number(data.outputTokens || 0)));
				if (!tok || tok <= 0) meta.turnsWithMissingUsage += 1;
			}
		}
	} catch {
		// best effort
	} finally {
		try {
			db?.close();
		} catch {
			// ignore
		}
	}
	return meta;
}

function findLatestFile(dir, predicate) {
	if (!existsSync(dir)) return null;
	const stack = [dir];
	while (stack.length) {
		const cur = stack.pop();
		let entries;
		try {
			entries = readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const full = join(cur, e.name);
			if (e.isDirectory()) {
				if (e.name === ".git" || e.name === "node_modules" || e.name === "workspace") continue;
				stack.push(full);
			} else if (predicate(full, e.name)) {
				return full;
			}
		}
	}
	return null;
}

function csvEscape(val) {
	const s = val === null || val === undefined ? "" : String(val);
	if (s.includes(",") || s.includes('"') || s.includes("\n")) {
		return `"${s.replace(/"/g, '""')}"`;
	}
	return s;
}

const CSV_COLUMNS = [
	"subset",
	"instance_id",
	"repo",
	"language",
	"working_dir",
	"completed_at",
	"harness_git_sha",
	"harness_dirty_files",
	"topology",
	"adaptive_delegate",
	"adaptive_regime",
	"swarm_size",
	"drivers",
	"models",
	"jev_decisions",
	"spawned_efforts",
	"run_status",
	"runner_exit_code",
	"delivered_pass",
	"delivered_score",
	"best_offline_pass",
	"best_offline_score",
	"discovery_loss",
	"nomination_loss",
	"auto_nominated",
	"partial_fallback",
	"eval_reason",
	"script_exit_code",
	"docker_exit_code",
	"eval_timed_out",
	"eval_wall_ms",
	"flaky_retries",
	"patch_bytes",
	"patch_lines",
	"changed_files",
	"tokens_total",
	"tokens_input",
	"tokens_output",
	"tokens_cache_read",
	"tokens_reasoning",
	"cache_hit_rate",
	"coord_token_share",
	"turns_missing_usage",
	"wall_ms",
	"outer_wall_ms",
	"llm_wait_ms",
	"quota_wait_ms",
	"tool_exec_ms",
	"grader_compute_ms",
	"first_worker_launch_ms",
	"time_to_first_valid_ms",
	"time_to_nomination_ms",
	"agent_count",
	"avg_parallelism",
	"peak_parallelism",
	"model_calls",
	"model_errors",
	"tool_calls",
	"tool_errors",
	"tool_error_rate",
	"eval_exec_calls",
	"eval_exec_errors",
	"web_search_calls",
	"external_net_shell_calls",
	"external_net_shell_succeeded",
	"evo_launch_count",
	"evo_await_count",
	"evo_nominate_count",
	"finding_reported_count",
	"message_count",
	"stall_detections",
	"zero_diff_stalls",
	"quota_events",
	"failover_count",
	"compactions",
	"harness_fault_count",
	"harness_fault_codes",
	"grade_details",
];

function loadExistingRecords(jsonlPath) {
	const byId = new Map();
	if (!existsSync(jsonlPath)) return byId;
	const lines = readFileSync(jsonlPath, "utf8").split("\n").filter((l) => l.trim());
	for (const line of lines) {
		try {
			const rec = JSON.parse(line);
			if (rec?.instance_id) byId.set(rec.instance_id, rec);
		} catch {
			// skip truncated line
		}
	}
	return byId;
}

function median(nums) {
	if (!nums.length) return 0;
	const s = [...nums].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function percentile(nums, p) {
	if (!nums.length) return 0;
	const s = [...nums].sort((a, b) => a - b);
	const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
	return s[idx];
}

function writeTelemetryArtifacts(recordsMap, subsets, manifest) {
	const records = [...recordsMap.values()].sort((a, b) => {
		if (a.subset !== b.subset) return a.subset - b.subset;
		return a.instance_id.localeCompare(b.instance_id);
	});

	// 1. telemetry.csv
	const csvLines = [CSV_COLUMNS.join(",")];
	for (const r of records) {
		csvLines.push(CSV_COLUMNS.map((c) => csvEscape(r[c])).join(","));
	}
	writeFileSync(join(OUT_DIR, "telemetry.csv"), csvLines.join("\n") + "\n", "utf8");

	// 2. Aggregated summary stats
	const total = records.length;
	const passed = records.filter((r) => r.delivered_pass).length;
	const bestOfflinePassed = records.filter((r) => r.best_offline_pass).length;
	const nomLossCases = records.filter((r) => r.best_offline_pass && !r.delivered_pass).length;
	const nonEmptyPatch = records.filter((r) => (r.patch_bytes || 0) > 0).length;
	const faulted = records.filter((r) => (r.harness_fault_count || 0) > 0 || r.runner_exit_code !== 0).length;
	const evalExecUsed = records.filter((r) => (r.eval_exec_calls || 0) > 0).length;
	const webSearchUsed = records.filter((r) => (r.web_search_calls || 0) > 0).length;
	const netShellSucceeded = records.filter((r) => (r.external_net_shell_succeeded || 0) > 0).length;
	const netShellAttempted = records.filter((r) => (r.external_net_shell_calls || 0) > 0).length;

	const reasonCounts = {};
	const faultCodeCounts = {};
	const delegateCounts = {};
	const byLanguage = {};
	const bySubset = {};

	for (const r of records) {
		const reason = r.eval_reason || "UNKNOWN";
		reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
		const del = r.adaptive_delegate || "unknown";
		delegateCounts[del] = (delegateCounts[del] || 0) + 1;
		for (const fc of String(r.harness_fault_codes || "").split(";").filter(Boolean)) {
			faultCodeCounts[fc] = (faultCodeCounts[fc] || 0) + 1;
		}
		const lang = r.language || "unknown";
		if (!byLanguage[lang]) byLanguage[lang] = { total: 0, passed: 0, bestOffline: 0, nonEmpty: 0, faults: 0, tokens: [], wallMs: [] };
		byLanguage[lang].total += 1;
		if (r.delivered_pass) byLanguage[lang].passed += 1;
		if (r.best_offline_pass) byLanguage[lang].bestOffline += 1;
		if ((r.patch_bytes || 0) > 0) byLanguage[lang].nonEmpty += 1;
		if ((r.harness_fault_count || 0) > 0 || r.runner_exit_code !== 0) byLanguage[lang].faults += 1;
		if (r.tokens_total > 0) byLanguage[lang].tokens.push(r.tokens_total);
		if (r.outer_wall_ms > 0) byLanguage[lang].wallMs.push(r.outer_wall_ms);

		const subKey = `subset-${String(r.subset).padStart(2, "0")}`;
		if (!bySubset[subKey]) bySubset[subKey] = { subset: r.subset, total: 0, passed: 0, bestOffline: 0, nonEmpty: 0, faults: 0, shas: new Set() };
		bySubset[subKey].total += 1;
		if (r.delivered_pass) bySubset[subKey].passed += 1;
		if (r.best_offline_pass) bySubset[subKey].bestOffline += 1;
		if ((r.patch_bytes || 0) > 0) bySubset[subKey].nonEmpty += 1;
		if ((r.harness_fault_count || 0) > 0 || r.runner_exit_code !== 0) bySubset[subKey].faults += 1;
		if (r.harness_git_sha) bySubset[subKey].shas.add(r.harness_git_sha.slice(0, 8));
	}

	const validTokens = records.map((r) => r.tokens_total).filter((x) => x > 0);
	const validWalls = records.map((r) => r.outer_wall_ms).filter((x) => x > 0);
	const validEvalMs = records.map((r) => r.eval_wall_ms).filter((x) => x > 0);

	const summary = {
		updatedAt: new Date().toISOString(),
		plannedTotal: manifest.totalInstances,
		completedTotal: total,
		deliveredPass: passed,
		deliveredPassRate: total ? Number((passed / total).toFixed(4)) : 0,
		bestOfflinePass: bestOfflinePassed,
		bestOfflinePassRate: total ? Number((bestOfflinePassed / total).toFixed(4)) : 0,
		nominationLossPassCount: nomLossCases,
		nonEmptyPatchCount: nonEmptyPatch,
		nonEmptyPatchRate: total ? Number((nonEmptyPatch / total).toFixed(4)) : 0,
		evalExecUsedCount: evalExecUsed,
		webSearchContaminatedCount: webSearchUsed,
		externalNetShellAttemptedCount: netShellAttempted,
		externalNetShellSucceededCount: netShellSucceeded,
		faultedOrCrashedCount: faulted,
		tokensMedian: Math.round(median(validTokens)),
		tokensP90: Math.round(percentile(validTokens, 90)),
		tokensTotalSum: validTokens.reduce((a, b) => a + b, 0),
		outerWallSecMedian: Number((median(validWalls) / 1000).toFixed(1)),
		outerWallSecP90: Number((percentile(validWalls, 90) / 1000).toFixed(1)),
		evalWallSecMedian: Number((median(validEvalMs) / 1000).toFixed(1)),
		reasonCounts,
		faultCodeCounts,
		delegateCounts,
		byLanguage: Object.fromEntries(
			Object.entries(byLanguage)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([k, v]) => [
					k,
					{
						total: v.total,
						passed: v.passed,
						passRate: Number((v.passed / v.total).toFixed(4)),
						bestOffline: v.bestOffline,
						nonEmpty: v.nonEmpty,
						faults: v.faults,
						medianTokens: Math.round(median(v.tokens)),
						medianWallSec: Number((median(v.wallMs) / 1000).toFixed(1)),
					},
				]),
		),
		bySubset: Object.fromEntries(
			Object.entries(bySubset)
				.sort(([, a], [, b]) => a.subset - b.subset)
				.map(([k, v]) => [
					k,
					{
						total: v.total,
						passed: v.passed,
						bestOffline: v.bestOffline,
						nonEmpty: v.nonEmpty,
						faults: v.faults,
						shas: [...v.shas],
					},
				]),
		),
	};
	writeFileSync(join(OUT_DIR, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");

	// Per-subset summaries
	mkdirSync(join(OUT_DIR, "subsets"), { recursive: true });
	for (const sub of subsets) {
		const subRecs = records.filter((r) => r.subset === sub.subset);
		if (!subRecs.length) continue;
		const subDir = join(OUT_DIR, "subsets", sub.label);
		mkdirSync(subDir, { recursive: true });
		writeFileSync(
			join(subDir, "summary.json"),
			JSON.stringify(
				{
					subset: sub.subset,
					label: sub.label,
					planned: sub.instanceIds.length,
					completed: subRecs.length,
					passed: subRecs.filter((r) => r.delivered_pass).length,
					bestOfflinePassed: subRecs.filter((r) => r.best_offline_pass).length,
					nonEmptyPatch: subRecs.filter((r) => (r.patch_bytes || 0) > 0).length,
					faulted: subRecs.filter((r) => (r.harness_fault_count || 0) > 0 || r.runner_exit_code !== 0).length,
					instances: subRecs.map((r) => ({
						instance_id: r.instance_id,
						language: r.language,
						passed: r.delivered_pass,
						best_offline: r.best_offline_pass,
						reason: r.eval_reason,
						patch_bytes: r.patch_bytes,
						tokens: r.tokens_total,
						wall_s: Number(((r.outer_wall_ms || 0) / 1000).toFixed(1)),
						faults: r.harness_fault_codes,
					})),
				},
				null,
				2,
			) + "\n",
			"utf8",
		);
	}

	// 3. Live Markdown Report
	const md = [
		"# SWE-Bench-ProMax Overnight Harness Telemetry Report",
		"",
		`Updated: \`${summary.updatedAt}\` · Completed: **${summary.completedTotal}/${summary.plannedTotal}**`,
		"",
		"## Executive Summary",
		"",
		`| Metric | Value |`,
		`| --- | ---: |`,
		`| Completed instances | ${summary.completedTotal} / ${summary.plannedTotal} |`,
		`| **Strict Delivered Pass** | **${summary.deliveredPass} / ${summary.completedTotal} (${(summary.deliveredPassRate * 100).toFixed(1)}%)** |`,
		`| Best Offline Candidate Pass | ${summary.bestOfflinePass} / ${summary.completedTotal} (${(summary.bestOfflinePassRate * 100).toFixed(1)}%) |`,
		`| Nomination Loss (passing candidate lost) | ${summary.nominationLossPassCount} |`,
		`| Non-Empty Patch Produced | ${summary.nonEmptyPatchCount} / ${summary.completedTotal} (${(summary.nonEmptyPatchRate * 100).toFixed(1)}%) |`,
		`| Runs using \`./.eval-exec\` | ${summary.evalExecUsedCount} / ${summary.completedTotal} |`,
		`| Runs with web search calls (integrity check, must be 0) | ${summary.webSearchContaminatedCount} / ${summary.completedTotal} |`,
		`| Runs with succeeded external-net shell calls (integrity check, must be 0) | ${summary.externalNetShellSucceededCount} / ${summary.completedTotal} (${summary.externalNetShellAttemptedCount} blocked attempts) |`,
		`| Harness Faults / Crashes | ${summary.faultedOrCrashedCount} |`,
		`| Median / P90 Tokens | ${summary.tokensMedian.toLocaleString()} / ${summary.tokensP90.toLocaleString()} |`,
		`| Total Tokens Consumed | ${summary.tokensTotalSum.toLocaleString()} |`,
		`| Median / P90 Wall Time (s) | ${summary.outerWallSecMedian}s / ${summary.outerWallSecP90}s |`,
		`| Median Docker Grade Time (s) | ${summary.evalWallSecMedian}s |`,
		"",
		"## Breakdown by Language",
		"",
		"| Language | Completed | Delivered Pass | Pass % | Best Offline | Non-Empty Patch | Faults | Med Tokens | Med Wall (s) |",
		"| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		...Object.entries(summary.byLanguage).map(
			([lang, v]) =>
				`| ${lang} | ${v.total} | ${v.passed} | ${(v.passRate * 100).toFixed(1)}% | ${v.bestOffline} | ${v.nonEmpty} | ${v.faults} | ${v.medianTokens.toLocaleString()} | ${v.medianWallSec} |`,
		),
		"",
		"## Breakdown by Eval Outcome Reason",
		"",
		"| Eval Reason | Count | Share |",
		"| --- | ---: | ---: |",
		...Object.entries(summary.reasonCounts)
			.sort(([, a], [, b]) => b - a)
			.map(([k, c]) => `| \`${k}\` | ${c} | ${total ? ((c / total) * 100).toFixed(1) : "0.0"}% |`),
		"",
		"## Breakdown by Subset",
		"",
		"| Subset | Completed | Delivered Pass | Best Offline | Non-Empty | Faults | Harness Commits |",
		"| --- | ---: | ---: | ---: | ---: | ---: | --- |",
		...Object.entries(summary.bySubset).map(
			([sub, v]) =>
				`| ${sub} | ${v.total} | ${v.passed} | ${v.bestOffline} | ${v.nonEmpty} | ${v.faults} | \`${v.shas.join(", ")}\` |`,
		),
		"",
		"## Harness Fault Codes",
		"",
		Object.keys(summary.faultCodeCounts).length
			? Object.entries(summary.faultCodeCounts)
					.sort(([, a], [, b]) => b - a)
					.map(([k, c]) => `- \`${k}\`: ${c}`)
					.join("\n")
			: "_None recorded._",
		"",
		"## Adaptive Delegate Routing",
		"",
		...Object.entries(summary.delegateCounts)
			.sort(([, a], [, b]) => b - a)
			.map(([k, c]) => `- \`${k}\`: ${c}`),
		"",
	].join("\n");
	writeFileSync(join(OUT_DIR, "OVERNIGHT-TELEMETRY-REPORT.md"), md, "utf8");
}

function updatePredsJson(predsPath, instanceId, modelTag, patchContent) {
	let preds = {};
	if (existsSync(predsPath)) {
		try {
			preds = JSON.parse(readFileSync(predsPath, "utf8"));
		} catch {
			preds = {};
		}
	}
	preds[instanceId] = {
		instance_id: instanceId,
		model_name_or_path: modelTag,
		model_patch: patchContent || "",
	};
	writeFileSync(predsPath, JSON.stringify(preds, null, 2) + "\n", "utf8");
}

function cleanupInstanceHeavyFiles(instOutDir, inst, keepImages, env) {
	// Remove heavy workspace/worktree clones AFTER scorecard & patch are persisted, keeping trace.db, scorecards, logs
	const runsDir = join(instOutDir, "runs");
	if (existsSync(runsDir)) {
		for (const runEntry of readdirSync(runsDir)) {
			const cellDir = join(runsDir, runEntry);
			for (const heavy of ["workspace", join("run", "worktrees"), join("run", "submissions")]) {
				const target = join(cellDir, heavy);
				if (existsSync(target)) {
					try {
						rmSync(target, { recursive: true, force: true });
					} catch {
						// best effort
					}
				}
			}
		}
	}
	if (!keepImages) {
		const cacheDir = join(
			homedir(),
			".cache",
			"onepiece-promax-cache",
			`${inst.instance_id}-${inst.base_commit.slice(0, 12)}`,
		);
		if (existsSync(cacheDir)) {
			try {
				rmSync(cacheDir, { recursive: true, force: true });
			} catch {
				// best effort
			}
		}
		spawnSync("docker", ["rmi", "-f", inst.image_name], { env, timeout: 60_000, stdio: "ignore" });
	}
}

async function main() {
	mkdirSync(OUT_DIR, { recursive: true });
	mkdirSync(join(OUT_DIR, "logs"), { recursive: true });
	mkdirSync(join(OUT_DIR, "patches"), { recursive: true });
	mkdirSync(join(OUT_DIR, "instances"), { recursive: true });

	const dataset = JSON.parse(readFileSync(DATASET_PATH, "utf8"));
	const byId = new Map(dataset.map((r) => [r.instance_id, r]));

	const manifestPath = join(OUT_DIR, "manifest.json");
	let manifest;
	if (existsSync(manifestPath)) {
		manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	} else {
		const subsets = buildStratifiedSubsets(dataset, SUBSET_SIZE);
		manifest = {
			createdAt: new Date().toISOString(),
			totalInstances: dataset.length,
			subsetSize: SUBSET_SIZE,
			subsets,
			config: {
				configPath: CONFIG_PATH ?? null,
				drivers: RESOLVED.drivers,
				rungs: RESOLVED.rungs,
				topology: RESOLVED.topology,
				decisionModel: RESOLVED.decisionModel,
				driverConcurrency: RESOLVED.driverConcurrency,
				enableFieldGuide: RESOLVED.enableFieldGuide,
				n: Number(RESOLVED.n),
				uncapped: RESOLVED.uncapped,
				budgetMode: RESOLVED.budgetMode,
				activeMs: RESOLVED.uncapped ? null : RESOLVED.activeMs,
				wallMs: RESOLVED.uncapped ? null : RESOLVED.wallMs,
				budgetTokens: RESOLVED.uncapped ? 0 : RESOLVED.budgetTokens,
				evalTimeoutMs: RESOLVED.evalTimeoutMs,
				memory: RESOLVED.memory,
				cpus: RESOLVED.cpus,
			},
		};
		writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
	}

	const { DOCKER_HOST: _dh, ...inheritedEnv } = process.env;
	const env = { ...inheritedEnv, DOCKER_CONTEXT: RESOLVED.dockerContext };

	// Verify Docker daemon before launching
	const dockerVer = execFileSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
		env,
		encoding: "utf8",
		timeout: 15_000,
	}).trim();
	console.log(
		`[promax-overnight] Docker server=${dockerVer} context=${env.DOCKER_CONTEXT} concurrency=${CONCURRENCY} ` +
			`uncapped=${RESOLVED.uncapped} jev=${RESOLVED.decisionModel} driverConcurrency=${RESOLVED.driverConcurrency} ` +
			`config=${CONFIG_PATH ?? "cli-flags"}`,
	);

	const allRecordsPath = join(OUT_DIR, "all-records.jsonl");
	const predsPath = join(OUT_DIR, "preds.json");
	const recordsMap = loadExistingRecords(allRecordsPath);

	let workQueue = [];
	if (values.ids) {
		const wanted = values.ids.split(",").map((s) => s.trim()).filter(Boolean);
		for (const iid of wanted) {
			const inst = byId.get(iid);
			if (!inst) throw new Error(`Unknown instance_id: ${iid}`);
			const subObj = manifest.subsets.find((s) => s.instanceIds.includes(iid));
			workQueue.push({ subset: subObj?.subset ?? 0, inst });
		}
	} else {
		const chosenSubsets = parseSubsetSpec(values.subsets, manifest.subsets.length);
		for (const subNum of chosenSubsets) {
			const sub = manifest.subsets.find((s) => s.subset === subNum);
			if (!sub) continue;
			for (const iid of sub.instanceIds) {
				const inst = byId.get(iid);
				if (inst) workQueue.push({ subset: sub.subset, inst });
			}
		}
	}

	const skipped = [];
	const todo = [];
	for (const item of workQueue) {
		if (!values.redo && recordsMap.has(item.inst.instance_id)) {
			skipped.push(item.inst.instance_id);
		} else {
			todo.push(item);
		}
	}
	console.log(
		`[promax-overnight] Queue=${workQueue.length} alreadyDone=${skipped.length} todo=${todo.length} subsets=${values.subsets}`,
	);

	let writeLock = Promise.resolve();
	const serializeWrite = (fn) => {
		writeLock = writeLock.then(fn, fn);
		return writeLock;
	};

	const runOne = async ({ subset, inst }) => {
		const iid = inst.instance_id;
		const instOutDir = join(OUT_DIR, "instances", iid);
		if (values.redo && existsSync(instOutDir)) {
			rmSync(instOutDir, { recursive: true, force: true });
		}
		mkdirSync(instOutDir, { recursive: true });
		const logPath = join(OUT_DIR, "logs", `${iid}.log`);
		const logFd = openSync(logPath, "w");
		const began = Date.now();
		const headSha = gitHead(ROOT);
		const dirtyFiles = gitDirtyCount(ROOT);

		const cliArgs = [
			"packages/eval-lab/src/cli.ts",
			"run",
			"--task",
			"swe-bench-promax",
			"--adapter",
			"v2",
			...(RESOLVED.routerConfigPath
				? ["--router-config", RESOLVED.routerConfigPath]
				: ["--drivers", RESOLVED.drivers]),
			"--rungs",
			RESOLVED.rungs,
			"--topology",
			RESOLVED.topology,
			"--decision-model",
			RESOLVED.decisionModel,
			"--concurrency",
			RESOLVED.driverConcurrency,
			"--n",
			RESOLVED.n,
			"--seeds",
			"1",
			"--budget-mode",
			RESOLVED.budgetMode,
			"--budget-tokens",
			String(RESOLVED.uncapped ? 0 : RESOLVED.budgetTokens),
			...(!RESOLVED.uncapped && RESOLVED.activeMs ? ["--active-ms", String(RESOLVED.activeMs)] : []),
			...(!RESOLVED.uncapped && RESOLVED.wallMs ? ["--wall-ms", String(RESOLVED.wallMs)] : []),
			...(RESOLVED.enableFieldGuide ? ["--field-guide"] : ["--no-field-guide"]),
			"--opt",
			`instanceId=${iid}`,
			"--opt",
			`dataset=${DATASET_PATH}`,
			"--opt",
			`eval=${EVAL_PATH}`,
			"--opt",
			`memory=${RESOLVED.memory}`,
			"--opt",
			`cpus=${RESOLVED.cpus}`,
			"--opt",
			`evalTimeoutMs=${RESOLVED.evalTimeoutMs}`,
			"--out",
			instOutDir,
			"--deny-read",
			join(ROOT, ".one_piece", "datasets"),
			"--deny-read",
			join(ROOT, ".one_piece", "eval-lab"),
			"--deny-read",
			join(ROOT, ".one_piece", "evals"),
			"--deny-read",
			join(OUT_DIR, "patches"),
			"--deny-read",
			join(OUT_DIR, "preds.json"),
		];

		console.log(`[subset-${String(subset).padStart(2, "0")}] START ${iid} (${inst.language}, ${inst.repo})`);
		const child = spawn(process.execPath, cliArgs, {
			cwd: ROOT,
			env,
			stdio: ["ignore", logFd, logFd],
			detached: true,
		});
		closeSync(logFd);

		const watchdogMs = RESOLVED.uncapped
			? RESOLVED.outerWatchdogMs
			: RESOLVED.wallMs
				? RESOLVED.wallMs + RESOLVED.evalTimeoutMs + 300_000
				: null;
		let watchdogFired = false;
		const watchdog = watchdogMs && watchdogMs > 0
			? setTimeout(() => {
				watchdogFired = true;
				console.error(`[subset-${String(subset).padStart(2, "0")}] WATCHDOG_TIMEOUT ${iid} after ${Math.round(watchdogMs / 1000)}s`);
				try {
					process.kill(-child.pid, "SIGTERM");
				} catch {
					// ignore
				}
				setTimeout(() => {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch {
						// ignore
					}
				}, 5_000).unref();
			}, watchdogMs)
			: null;

		const exitResult = await new Promise((resolveExit) => {
			child.once("error", (err) => {
				if (watchdog) clearTimeout(watchdog);
				resolveExit({ exitCode: -1, signal: null, error: err.message });
			});
			child.once("exit", (exitCode, signal) => {
				if (watchdog) clearTimeout(watchdog);
				resolveExit({ exitCode: exitCode ?? -1, signal, error: watchdogFired ? "WATCHDOG_TIMEOUT" : null });
			});
		});
		const outerWallMs = Date.now() - began;

		// Parse scorecard if emitted
		const resultsJsonl = join(instOutDir, "results.jsonl");
		let sc = null;
		if (existsSync(resultsJsonl)) {
			const lines = readFileSync(resultsJsonl, "utf8").trim().split("\n").filter(Boolean);
			if (lines.length) {
				try {
					sc = JSON.parse(lines[lines.length - 1]);
				} catch {
					sc = null;
				}
			}
		}

		// Extract saved model patch
		let patchContent = "";
		const stagedPatch = findLatestFile(instOutDir, (full, name) => name === "model.patch" && full.includes("eval-stage"));
		if (stagedPatch && existsSync(stagedPatch)) {
			patchContent = readFileSync(stagedPatch, "utf8");
		}
		writeFileSync(join(OUT_DIR, "patches", `${iid}.patch`), patchContent, "utf8");

		// Inspect trace.db for deep harness telemetry
		const traceDb = findLatestFile(instOutDir, (_full, name) => name === "trace.db");
		const traceMeta = inspectTraceDb(traceDb);

		const cm = sc?.customMetrics ?? {};
		const faults = Array.isArray(sc?.harnessFaults) ? sc.harnessFaults : [];
		const faultCodes = faults.map((f) => f.code);
		if (exitResult.error === "WATCHDOG_TIMEOUT") {
			faultCodes.push("WATCHDOG_TIMEOUT");
		} else if (!sc && exitResult.exitCode !== 0) {
			faultCodes.push("RUNNER_CRASH");
		}

		const logTail = existsSync(logPath)
			? readFileSync(logPath, "utf8").trim().split("\n").slice(-6).join(" | ").slice(-350)
			: "";

		const record = {
			subset,
			instance_id: iid,
			repo: inst.repo,
			language: inst.language,
			working_dir: inst.working_dir,
			completed_at: new Date().toISOString(),
			harness_git_sha: sc?.reproducibility?.harnessGitSha ?? headSha,
			harness_dirty_files: dirtyFiles,
			topology: sc?.reproducibility?.topology ?? RESOLVED.topology,
			adaptive_delegate: traceMeta.adaptiveDelegate,
			adaptive_regime: traceMeta.adaptiveRegime,
			swarm_size: sc?.dynamics?.swarmSize ?? Number(RESOLVED.n),
			drivers: (sc?.reproducibility?.driverIds ?? []).join("+") || RESOLVED.drivers,
			models: (sc?.reproducibility?.modelIds ?? []).join("+"),
			jev_decisions: traceMeta.jevDecisions,
			spawned_efforts: Object.entries(traceMeta.spawnedEfforts).map(([k, v]) => `${k}:${v}`).join(";"),
			run_status: sc?.status ?? (exitResult.exitCode === 0 ? "done" : "crashed"),
			runner_exit_code: exitResult.exitCode,
			delivered_pass: Boolean(sc?.deliveredPass),
			delivered_score: Number(sc?.deliveredScore ?? 0),
			best_offline_pass: Boolean(sc?.bestOfflinePass),
			best_offline_score: Number(sc?.bestOfflineScore ?? 0),
			discovery_loss: Number(sc?.losses?.discoveryLoss ?? 1),
			nomination_loss: Number(sc?.losses?.nominationLoss ?? 0),
			auto_nominated: Boolean(sc?.autoNominated),
			partial_fallback: Boolean(sc?.partialFallback),
			eval_reason: String(cm.evalReason ?? (sc ? "UNKNOWN" : "RUNNER_CRASH")),
			script_exit_code: cm.scriptExitCode ?? "",
			docker_exit_code: cm.dockerExitCode ?? "",
			eval_timed_out: Boolean(cm.timedOut),
			eval_wall_ms: Number(cm.evalWallMs ?? 0),
			flaky_retries: Number(cm.flakyRetries ?? 0),
			patch_bytes: Number(cm.patchBytes ?? Buffer.byteLength(patchContent, "utf8")),
			patch_lines: Number(cm.patchLines ?? (patchContent.trim() ? patchContent.split("\n").length : 0)),
			changed_files: Number(cm.changedFilesCount ?? 0),
			tokens_total: Number(sc?.tokens?.total ?? 0),
			tokens_input: Number(sc?.tokens?.input ?? 0),
			tokens_output: Number(sc?.tokens?.output ?? 0),
			tokens_cache_read: Number(sc?.tokens?.cacheRead ?? 0),
			tokens_reasoning: Number(sc?.tokens?.reasoning ?? 0),
			cache_hit_rate: sc?.tokens?.cacheHitRate !== undefined ? Number(sc.tokens.cacheHitRate.toFixed(4)) : "",
			coord_token_share: sc?.tokens?.coordinationTokenShare !== undefined ? Number(sc.tokens.coordinationTokenShare.toFixed(4)) : "",
			turns_missing_usage: traceMeta.turnsWithMissingUsage,
			wall_ms: Number(sc?.time?.wallClockMs ?? 0),
			outer_wall_ms: outerWallMs,
			llm_wait_ms: Number(sc?.time?.llmWaitMs ?? 0),
			quota_wait_ms: Number(sc?.time?.quotaWaitMs ?? 0),
			tool_exec_ms: Number(sc?.time?.toolExecMs ?? 0),
			grader_compute_ms: Number(sc?.time?.graderComputeMs ?? 0),
			first_worker_launch_ms: traceMeta.firstWorkerLaunchMs ?? "",
			time_to_first_valid_ms: sc?.time?.timeToFirstValidMs ?? "",
			time_to_nomination_ms: sc?.time?.timeToNominationMs ?? "",
			agent_count: Number(sc?.dynamics?.agentCount ?? 0),
			avg_parallelism: Number(sc?.dynamics?.avgParallelism ?? 0),
			peak_parallelism: Number(sc?.dynamics?.peakParallelism ?? 0),
			model_calls: Number(sc?.dynamics?.modelCalls ?? 0),
			model_errors: Number(sc?.dynamics?.modelErrors ?? 0),
			tool_calls: Number(sc?.dynamics?.toolCalls ?? 0),
			tool_errors: Number(sc?.dynamics?.toolErrors ?? 0),
			tool_error_rate: sc?.dynamics?.toolErrorRate !== undefined ? Number(sc.dynamics.toolErrorRate.toFixed(4)) : "",
			eval_exec_calls: traceMeta.evalExecCalls,
			eval_exec_errors: traceMeta.evalExecErrors,
			web_search_calls: traceMeta.webSearchCalls,
			external_net_shell_calls: traceMeta.externalNetShellCalls,
			external_net_shell_succeeded: traceMeta.externalNetShellSucceeded,
			evo_launch_count: traceMeta.evoLaunchCount,
			evo_await_count: traceMeta.evoAwaitCount,
			evo_nominate_count: traceMeta.evoNominateCount,
			finding_reported_count: traceMeta.findingReportedCount,
			message_count: Number(sc?.dynamics?.messageCount ?? 0),
			stall_detections: Number(sc?.dynamics?.stallDetections ?? 0),
			zero_diff_stalls: traceMeta.zeroDiffStalls,
			quota_events: traceMeta.quotaEvents,
			failover_count: Number(sc?.dynamics?.failoverCount ?? 0),
			compactions: Number(sc?.dynamics?.compactions ?? 0),
			harness_fault_count: faultCodes.length,
			harness_fault_codes: faultCodes.join(";"),
			grade_details: sc?.gradeDetails ?? logTail,
		};

		cleanupInstanceHeavyFiles(instOutDir, inst, Boolean(RESOLVED.keepImages), env);

		await serializeWrite(async () => {
			recordsMap.set(iid, record);
			writeFileSync(
				allRecordsPath,
				[...recordsMap.values()].map((r) => JSON.stringify(r)).join("\n") + "\n",
				"utf8",
			);
			updatePredsJson(predsPath, iid, `one_piece:${RESOLVED.topology}-n${RESOLVED.n}(${record.drivers})`, patchContent);
			writeTelemetryArtifacts(recordsMap, manifest.subsets, manifest);
		});

		console.log(
			`[subset-${String(subset).padStart(2, "0")}] DONE  ${iid} (${inst.language}) ` +
				`pass=${record.delivered_pass} offline=${record.best_offline_pass} reason=${record.eval_reason} ` +
				`patch=${record.patch_bytes}B tokens=${record.tokens_total} wall=${(outerWallMs / 1000).toFixed(1)}s ` +
				`evalExec=${record.eval_exec_calls} netOk=${record.external_net_shell_succeeded}/${record.external_net_shell_calls} faults=${record.harness_fault_codes || "none"}`,
		);
	};

	// Execute subset-by-subset with bounded concurrency so Docker disk is reclaimed cleanly between subsets
	const bySubsetQueue = new Map();
	for (const item of todo) {
		if (!bySubsetQueue.has(item.subset)) bySubsetQueue.set(item.subset, []);
		bySubsetQueue.get(item.subset).push(item);
	}
	const orderedSubsets = [...bySubsetQueue.keys()].sort((a, b) => a - b);
	for (const subNum of orderedSubsets) {
		const batch = bySubsetQueue.get(subNum);
		const subLabel = `subset-${String(subNum).padStart(2, "0")}`;
		console.log(`[promax-overnight] === Starting ${subLabel} (${batch.length} todo) ===`);
		let nextIdx = 0;
		const workers = Array.from({ length: Math.min(CONCURRENCY, batch.length) }, async () => {
			while (true) {
				const idx = nextIdx++;
				if (idx >= batch.length) break;
				await runOne(batch[idx]);
			}
		});
		await Promise.all(workers);

		// Reclaim all unused images/containers/layers safely while 0 workers are active
		if (!RESOLVED.keepImages) {
			console.log(`[promax-overnight] Pruning Docker images/containers after ${subLabel}...`);
			spawnSync("docker", ["container", "prune", "-f"], { env, timeout: 60_000, stdio: "ignore" });
			spawnSync("docker", ["image", "prune", "-af"], { env, timeout: 120_000, stdio: "ignore" });
			spawnSync("docker", ["builder", "prune", "-af"], { env, timeout: 60_000, stdio: "ignore" });
		}
		const doneNow = recordsMap.size;
		const passNow = [...recordsMap.values()].filter((r) => r.delivered_pass).length;
		console.log(`[promax-overnight] === Finished ${subLabel} | Cumulative: ${passNow}/${doneNow} passed (${doneNow}/${manifest.totalInstances} done) ===`);
	}

	// Final summary write
	await serializeWrite(async () => {
		writeTelemetryArtifacts(recordsMap, manifest.subsets, manifest);
	});
	const doneCount = recordsMap.size;
	const passCount = [...recordsMap.values()].filter((r) => r.delivered_pass).length;
	console.log(`[promax-overnight] FINISHED batch. Total completed=${doneCount}/${manifest.totalInstances}, passed=${passCount}/${doneCount}.`);
}

main().catch((err) => {
	console.error("[promax-overnight] FATAL:", err);
	process.exitCode = 1;
});
