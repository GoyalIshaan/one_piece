#!/usr/bin/env node
/**
 * Base-Run Campaign Launcher & Telemetry Digest Generator for the 3 real-world swarm evals:
 *   - Wave 1 (`audit`):   cpython-contradiction-audit
 *   - Wave 2 (`dulwich`): commit0-dulwich
 *   - Wave 3 (`lua`):     programbench-lua
 *
 * Defaults (from tools/swarm-base-run.config.json):
 *   - Uncapped budgets (`--budget-tokens 0`, no wall/active cap) to observe natural self-stopping
 *   - 8-model CLI subscription ensemble (`gemini-carbon` excluded; tweakable effort via `--effort` / `--effort-by-role`)
 *   - 3 runs per benchmark with DMs disabled (`none`) by default (override via `--dms-schedule`)
 *   - Automatic ledger ingestion + offline Jev `post_adoption` indexing + Markdown/JSON Telemetry Digest
 *
 * Usage:
 *   node tools/swarm-base-campaign.mjs --wave audit [--dms-schedule none,none,none] [--effort medium] [--effort-by-role planner=medium,worker=high] [--dry-run]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { EvalLedger } from "../packages/eval-lab/src/ledger.ts";
import { summarizePostAdoptionScores } from "../packages/eval-lab/src/trace-indexer.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG = join(ROOT, "tools", "swarm-base-run.config.json");

const WAVE_TO_TASKS = {
	audit: ["cpython-contradiction-audit"],
	dulwich: ["commit0-dulwich"],
	lua: ["programbench-lua"],
	all: ["cpython-contradiction-audit", "commit0-dulwich", "programbench-lua"],
};

const { values } = parseArgs({
	options: {
		wave: { type: "string", default: "audit" },
		config: { type: "string", default: DEFAULT_CONFIG },
		out: { type: "string" },
		"dms-schedule": { type: "string" },
		"board-push-mode": { type: "string" },
		"board-push-interval-ms": { type: "string" },
		"board-push-tool-streak": { type: "string" },
		"board-push-min-gap-ms": { type: "string" },
		"board-push-max-bytes": { type: "string" },
		"no-board-push-checkpoint-resume": { type: "boolean", default: false },
		"feed-delivery": { type: "string" },
		"feed-batch-size": { type: "string" },
		"feed-min-tools": { type: "string" },
		"feed-queue-threshold": { type: "string" },
		"feed-urgent-threshold": { type: "string" },
		"no-feed-seed-on-spawn": { type: "boolean", default: false },
		"arm-label": { type: "string" },
		topology: { type: "string" },
		n: { type: "string" },
		effort: { type: "string" },
		"effort-by-role": { type: "string" },
		"decision-model": { type: "string" },
		opt: { type: "string", multiple: true },
		resume: { type: "boolean", default: false },
		"skip-index": { type: "boolean", default: false },
		"dry-run": { type: "boolean", default: false },
	},
});

const configPath = resolve(ROOT, values.config);
const cfg = JSON.parse(readFileSync(configPath, "utf8"));
const waveKey = String(values.wave ?? "audit").toLowerCase();
const tasks = WAVE_TO_TASKS[waveKey];
if (!tasks) {
	throw new Error(`Unknown --wave "${values.wave}". Supported: audit, dulwich, lua, all`);
}

const dmsSchedule = (values["dms-schedule"] ?? (cfg.swarm?.dms_schedule ?? ["none", "none", "none"]).join(","))
	.split(",")
	.map((s) => s.trim())
	.filter((s) => s === "read-write" || s === "none");
if (!dmsSchedule.length) {
	throw new Error("dms-schedule must contain at least one of 'read-write' or 'none'");
}

const boardPushMode = values["board-push-mode"] ?? cfg.swarm?.board_push_mode ?? "off";
if (boardPushMode !== "off" && boardPushMode !== "push-ledger" && boardPushMode !== "jev-feed") {
	throw new Error(`Unknown --board-push-mode "${boardPushMode}". Supported: off, push-ledger, jev-feed`);
}
const armLabel =
	values["arm-label"] ??
	(boardPushMode === "jev-feed"
		? "arm-c-jev-feed"
		: boardPushMode === "push-ledger"
			? "arm-b-push-ledger"
			: `base-${waveKey}`);

const topology = values.topology ?? cfg.swarm?.topology ?? "recursive-planners";
const nVal = String(values.n ?? cfg.swarm?.n ?? 64);
const decisionModel = values["decision-model"] ?? cfg.swarm?.decision_model ?? "auto";
const concurrencyMode = cfg.routing?.concurrency_mode ?? "physics";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outRoot = resolve(ROOT, values.out ?? join(cfg.out_dir ?? ".one_piece/swarm-base-runs", `${stamp}-${waveKey}`));
const ledgerDb = join(outRoot, "ledger.sqlite");

function runEvalCli(args, label) {
	console.log(`\n[${label}] node ${args.join(" ")}`);
	if (values["dry-run"]) return;
	execFileSync("node", args, {
		cwd: ROOT,
		stdio: "inherit",
		env: process.env,
	});
}

function loadScorecards(dir) {
	const out = [];
	const scDir = join(dir, "scorecards");
	if (!existsSync(scDir)) return out;
	for (const f of readdirSync(scDir).sort()) {
		if (!f.endsWith(".json")) continue;
		out.push(JSON.parse(readFileSync(join(scDir, f), "utf8")));
	}
	return out;
}

function loadJevAdoptionByRunId(dbPath) {
	const map = new Map();
	if (!existsSync(dbPath)) return map;
	const ledger = new EvalLedger(dbPath);
	try {
		const runs = ledger.listRuns({});
		for (const r of runs) {
			const scores = ledger.listTraceScores({ runKey: r.runKey });
			map.set(r.runId, summarizePostAdoptionScores(scores));
		}
	} finally {
		ledger.close();
	}
	return map;
}

function renderDigest(entries) {
	const lines = [
		`# Base-Run Swarm Telemetry Digest (${waveKey}${boardPushMode !== "off" ? ` · ${boardPushMode}` : ""})`,
		"",
		`Config: \`${configPath}\` · Topology: \`${topology}\` · Target Scale: \`N=${nVal}\` · Push Mode: \`${boardPushMode}\` · Budget: **Uncapped**`,
		"",
		"| Task | Run | DMs | Push Mode | Ledger Pushes | Push Via | Feed R Tok | Feed Filt / Nudge / Pop | Score | AULC | Total Tok | Fresh In | KV Hit | Cumul KV | Silent Comp | Post-Comp Miss | Board W/R Tok | Piggyback Tok | DMs | Empty Poll | Max Tunnel | Max Uninformed | Jev Adopt | Med Lat | Agents (Peak) | Conflicts | Coverage | Active (s) |",
		"| --- | ---: | --- | --- | ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: | ---: | ---: |",
	];
	for (const e of entries) {
		const c = e.scorecard;
		const b = c.mechanisms?.board ?? {};
		const f = c.mechanisms?.forest ?? {};
		const integ = c.mechanisms?.integration ?? {};
		const jev = e.jevAdoption;
		const jevAdoptStr =
			jev && jev.evaluatedPairs > 0
				? `${jev.adoptedPairs}/${jev.evaluatedPairs} (${(jev.adoptionRate * 100).toFixed(1)}%)`
				: "n/a";
		const jevLatStr =
			jev && typeof jev.medianAdoptionLatencyMs === "number"
				? `${(jev.medianAdoptionLatencyMs / 1000).toFixed(1)}s`
				: "n/a";
		const cov = typeof c.customMetrics?.corpusCoverage === "number" ? `${(c.customMetrics.corpusCoverage * 100).toFixed(1)}%` : "n/a";
		const activeSec = Math.round(((c.time?.activeMs ?? c.time?.wallClockMs ?? 0) / 1000));
		const pushViaStr =
			b.ledgerPushByVia && Object.keys(b.ledgerPushByVia).length > 0
				? Object.entries(b.ledgerPushByVia)
						.map(([k, v]) => `${k}:${v}`)
						.join(",")
				: "—";
		const pushModeStr = b.boardPushMode ?? e.boardPushMode ?? "off";
		const maxUninfStr = b.maxUninformedStreak ?? b.maxTunnelVisionStreak ?? 0;
		const feedSummaryStr =
			typeof b.feedRoutedPosts === "number" && b.feedRoutedPosts > 0
				? `${((b.feedFilteredRate ?? 0) * 100).toFixed(0)}% / ${b.feedNudgeCount ?? 0} / ${b.feedPoppedItems ?? 0}`
				: "—";
		lines.push(
			`| ${c.taskId} | #${e.runIndex} (s${c.reproducibility.seed}) | ${e.dmsMode} | ${pushModeStr} | ${b.ledgerPushCount ?? 0} | ${pushViaStr} | ${b.feedReadTokens ?? 0} | ${feedSummaryStr} | ${c.deliveredScore.toFixed(3)} | ${(c.anytime?.aulcTokens ?? 0).toFixed(3)} | ${c.tokens.total.toLocaleString()} | ${(c.tokens.freshInput ?? 0).toLocaleString()} | ${((c.tokens.cacheHitRate ?? 0) * 100).toFixed(1)}% | ${(c.tokens.cumulativeContextTokens ?? 0).toLocaleString()} | ${c.dynamics.inferredSilentCompactions ?? 0} | ${(c.tokens.postCompactionCacheMissTokens ?? 0).toLocaleString()} | ${b.boardWriteTokens ?? 0}/${b.boardReadTokens ?? 0} | ${b.notificationTokensInjected ?? 0} | ${b.dmCount ?? 0} | ${((b.emptyPollRate ?? 0) * 100).toFixed(1)}% | ${b.maxTunnelVisionStreak ?? 0} | ${maxUninfStr} | ${jevAdoptStr} | ${jevLatStr} | ${f.totalAgentsSpawned ?? c.dynamics.agentCount} (${c.dynamics.peakParallelism}) | ${integ.conflictsDetected ?? 0} | ${cov} | ${activeSec}s |`,
		);
	}
	return lines.join("\n") + "\n";
}

if (!values["dry-run"]) mkdirSync(outRoot, { recursive: true });

const executedCells = [];
for (const taskId of tasks) {
	for (let idx = 0; idx < dmsSchedule.length; idx++) {
		const dmsMode = dmsSchedule[idx];
		const seed = idx + 1;
		const cellTag = `${taskId}-run${idx + 1}-dms-${dmsMode}`;
		const cellOut = join(outRoot, cellTag);
		const cliArgs = [
			"packages/eval-lab/src/cli.ts",
			"run",
			"--task",
			taskId,
			"--adapter",
			"v2",
			"--rungs",
			"swarm",
			"--topology",
			topology,
			"--n",
			nVal,
			"--seeds",
			String(seed),
			"--budget-tokens",
			"0",
			"--budget-mode",
			"active_runtime",
			"--router-config",
			configPath,
			"--concurrency",
			concurrencyMode,
			"--decision-model",
			decisionModel,
			"--dms-mode",
			dmsMode,
			"--out",
			cellOut,
		];
		if (boardPushMode !== "off") cliArgs.push("--board-push-mode", boardPushMode);
		if (values["board-push-interval-ms"]) cliArgs.push("--board-push-interval-ms", values["board-push-interval-ms"]);
		if (values["board-push-tool-streak"]) cliArgs.push("--board-push-tool-streak", values["board-push-tool-streak"]);
		if (values["board-push-min-gap-ms"]) cliArgs.push("--board-push-min-gap-ms", values["board-push-min-gap-ms"]);
		if (values["board-push-max-bytes"]) cliArgs.push("--board-push-max-bytes", values["board-push-max-bytes"]);
		if (values["no-board-push-checkpoint-resume"]) cliArgs.push("--no-board-push-checkpoint-resume");
		if (values["feed-delivery"]) cliArgs.push("--feed-delivery", values["feed-delivery"]);
		if (values["feed-batch-size"]) cliArgs.push("--feed-batch-size", values["feed-batch-size"]);
		if (values["feed-min-tools"]) cliArgs.push("--feed-min-tools", values["feed-min-tools"]);
		if (values["feed-queue-threshold"]) cliArgs.push("--feed-queue-threshold", values["feed-queue-threshold"]);
		if (values["feed-urgent-threshold"]) cliArgs.push("--feed-urgent-threshold", values["feed-urgent-threshold"]);
		if (values["no-feed-seed-on-spawn"]) cliArgs.push("--no-feed-seed-on-spawn");
		if (values.effort) cliArgs.push("--effort", values.effort);
		if (values["effort-by-role"]) cliArgs.push("--effort-by-role", values["effort-by-role"]);
		for (const o of values.opt ?? []) cliArgs.push("--opt", o);

		const alreadyDone = values.resume && loadScorecards(cellOut).length > 0;
		if (alreadyDone) {
			console.log(`\n[resume:skip] ${cellTag} already has scorecard(s) in ${cellOut}`);
		} else {
			runEvalCli(cliArgs, cellTag);
		}
		executedCells.push({ taskId, runIndex: idx + 1, seed, dmsMode, boardPushMode, cellOut, cellTag });

		if (!values["dry-run"]) {
			runEvalCli(
				[
					"packages/eval-lab/src/cli.ts",
					"ledger",
					"ingest",
					"--dir",
					cellOut,
					"--gen",
					armLabel,
					"--label",
					cellTag,
					"--ledger",
					ledgerDb,
				],
				`ingest:${cellTag}`,
			);
		}
	}
}

if (!values["dry-run"] && !values["skip-index"] && existsSync(ledgerDb)) {
	runEvalCli(
		[
			"packages/eval-lab/src/cli.ts",
			"index",
			"--ledger",
			ledgerDb,
			"--probes",
			"post_adoption,ignored_board_signal,coordination_chatter_waste",
			"--concurrency",
			"4",
		],
		"offline-jev-index",
	);
}

if (!values["dry-run"]) {
	const jevByRun = loadJevAdoptionByRunId(ledgerDb);
	const entries = [];
	for (const cell of executedCells) {
		for (const sc of loadScorecards(cell.cellOut)) {
			entries.push({ ...cell, scorecard: sc, jevAdoption: jevByRun.get(sc.runId) ?? null });
		}
	}
	const digestMd = renderDigest(entries);
	writeFileSync(join(outRoot, "base-telemetry-digest.md"), digestMd, "utf8");
	writeFileSync(join(outRoot, "base-telemetry-digest.json"), JSON.stringify(entries, null, 2) + "\n", "utf8");
	console.log("\n" + digestMd);
	console.log(`Saved Base-Run Telemetry Digest -> ${join(outRoot, "base-telemetry-digest.md")}`);
} else {
	console.log(`\n[dry-run] Planned ${executedCells.length} uncapped base run(s) into ${outRoot}.`);
}
