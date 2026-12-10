import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { extractEffortPolicyFromRunConfig, parseEffortOverrideMap } from "../src/adapters/v2.ts";
import { runTaskCalibration } from "../src/calibration.ts";
import type { CanonicalEvent } from "../src/contracts.ts";
import { computeBoardCommMetrics, computeCliKvAndCompactionMetrics, readTranscriptApiUsageSteps } from "../src/scorecard.ts";
import { parsePytestCounts } from "../src/tasks/commit0-dulwich/index.ts";
import { cpythonContradictionAuditTask } from "../src/tasks/cpython-contradiction-audit/index.ts";
import { scoreProgramBenchEvalJson } from "../src/tasks/programbench-lua/index.ts";
import { extractPostExposureWindows, summarizePostAdoptionScores } from "../src/trace-indexer.ts";
import type { OfflineTraceSnapshot } from "../src/trace-navigator.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function ev(seq: number, ts: number, type: string, data: Record<string, unknown>, agentId?: string): CanonicalEvent {
	return { seq, ts, runId: "run_test", type, agentId, data };
}

describe("CLI-aware KV, silent-compaction & board communication telemetry", () => {
	it("detects silent CLI black-box compactions and computes freshInput + cumulativeContextTokens accurately", () => {
		const events: CanonicalEvent[] = [
			ev(1, 1000, "agent.turn", { inputTokens: 100_000, cachedTokens: 90_000, cacheHitRate: 0.90 }, "agt_1"),
			ev(2, 2000, "agent.turn", { inputTokens: 180_000, cachedTokens: 171_000, cacheHitRate: 0.95 }, "agt_1"),
			// Silent CLI compaction: input plunges 180k -> 32k, cacheHitRate crashes 95% -> 6%
			ev(3, 3000, "agent.turn", { inputTokens: 32_000, cachedTokens: 2_000, cacheHitRate: 0.0625 }, "agt_1"),
			// Recovery on next turn
			ev(4, 4000, "agent.turn", { inputTokens: 35_000, cachedTokens: 31_500, cacheHitRate: 0.90 }, "agt_1"),
			// Explicit compaction on agt_2 should NOT increment inferredSilentCompactions, but counts postCompactionCacheMissTokens
			ev(5, 5000, "agent.turn", { inputTokens: 80_000, cachedTokens: 72_000, cacheHitRate: 0.90 }, "agt_2"),
			ev(6, 5500, "agent.compacted", { strategy: "anchor", beforeTokens: 80_000, afterTokens: 20_000 }, "agt_2"),
			ev(7, 6000, "agent.turn", { inputTokens: 22_000, cachedTokens: 2_000, cacheHitRate: 0.09 }, "agt_2"),
		];
		const m = computeCliKvAndCompactionMetrics(events);
		expect(m.inferredSilentCompactions).toBe(1);
		expect(m.cumulativeContextTokens).toBe(100_000 + 180_000 + 32_000 + 35_000 + 80_000 + 22_000);
		expect(m.freshInput).toBe(10_000 + 9_000 + 30_000 + 3_500 + 8_000 + 20_000);
		expect(m.postCompactionCacheMissTokens).toBe(30_000 + 20_000);
	});

	it("parses intra-turn apiUsageSteps from run/transcripts/*.jsonl to detect silent CLI compactions", () => {
		const dir = mkdtempSync(join(tmpdir(), "op-transcript-compaction-"));
		try {
			// Agent 1: single outer turn with 3 API calls where call #3 drops sharply from 160k -> 28k & 92% -> 7% cache hit
			writeFileSync(
				join(dir, "agt_cli_1.jsonl"),
				JSON.stringify({
					turn: 1,
					apiUsageSteps: [
						{ inputTokens: 90_000, cachedTokens: 81_000, outputTokens: 500 },
						{ inputTokens: 160_000, cachedTokens: 147_200, outputTokens: 800 },
						{ inputTokens: 28_000, cachedTokens: 2_000, outputTokens: 400 },
					],
				}) + "\n",
				"utf8",
			);
			// Agent 2: explicit compaction marker resets without counting as silent compaction
			writeFileSync(
				join(dir, "agt_cli_2.jsonl"),
				JSON.stringify({
					turn: 1,
					apiUsageSteps: [
						{ inputTokens: 120_000, cachedTokens: 108_000 },
						{ compacted: true },
						{ inputTokens: 25_000, cachedTokens: 2_000 },
					],
				}) + "\n",
				"utf8",
			);
			const stepsByAgent = readTranscriptApiUsageSteps(dir);
			expect(stepsByAgent.size).toBe(2);
			const m = computeCliKvAndCompactionMetrics(
				[ev(1, 1000, "agent.turn", { inputTokens: 278_000, cachedTokens: 230_200 }, "agt_cli_1")],
				stepsByAgent,
			);
			expect(m.inferredSilentCompactions).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("computes boardWriteTokens, boardReadTokens, notificationTokensInjected, emptyPollRate & tunnel-vision streaks", () => {
		const events: CanonicalEvent[] = [
			ev(1, 100, "board.posted", { postId: "pst_a1", authorAgentId: "agt_a" }, "agt_a"),
			ev(2, 110, "mcp.tool_call", { tool: "board_post", argBytes: 400, args: { text: "x" } }, "agt_a"),
			// agt_b executes 4 consecutive work calls before checking board
			ev(3, 200, "driver.tool_call", { tool: "read_file" }, "agt_b"),
			ev(4, 210, "driver.tool_call", { tool: "read_file" }, "agt_b"),
			ev(5, 220, "driver.tool_call", { tool: "bash" }, "agt_b"),
			ev(6, 230, "driver.tool_call", { tool: "edit_file" }, "agt_b"),
			// Empty search poll
			ev(7, 240, "mcp.tool_call", { tool: "board_search" }, "agt_b"),
			ev(8, 250, "mcp.tool_result", { tool: "board_search", bytes: 120, emptyResult: true, returnedPostIds: [] }, "agt_b"),
			// Non-empty search poll with piggyback notification bytes
			ev(9, 260, "mcp.tool_call", { tool: "board_search" }, "agt_b"),
			ev(
				10,
				270,
				"mcp.tool_result",
				{ tool: "board_search", bytes: 1000, notificationBytes: 200, emptyResult: false, returnedPostIds: ["pst_a1"] },
				"agt_b",
			),
		];
		const m = computeBoardCommMetrics(events, []);
		expect(m.boardWriteTokens).toBe(100);
		expect(m.boardReadTokens).toBe(Math.ceil((120 + 800) / 4));
		expect(m.notificationTokensInjected).toBe(50);
		expect(m.emptyPollCount).toBe(1);
		expect(m.emptyPollRate).toBe(0.5);
		expect(m.maxTunnelVisionStreak).toBe(4);
		expect(m.uniquePostsExposed).toBe(1);
	});
});

describe("Offline Jev post_adoption exposure extractor & summary", () => {
	it("extracts exact post -> recipient exposure -> follow-up action windows and summarizes latency", () => {
		const snapshot: OfflineTraceSnapshot = {
			runId: "run_adopt",
			traceDbPath: "/tmp/trace.db",
			events: [
				ev(1, 10_000, "board.posted", { postId: "pst_001", channel: "swarm", topic: "lua-vm", summary: "table.sort comparator rule", body: "Lua 5.4 rejects non-strict weak ordering." }, "agt_author"),
				ev(2, 15_000, "mcp.tool_result", { tool: "board_search", returnedPostIds: ["pst_001"], emptyResult: false, bytes: 320 }, "agt_reader"),
				ev(3, 18_000, "driver.tool_call", { tool: "edit_file", argsPreview: "stdlib_table.c" }, "agt_reader"),
				ev(4, 21_000, "driver.tool_call", { tool: "bash", argsPreview: "bash compile.sh" }, "agt_reader"),
			],
			agents: [],
			posts: [
				{
					id: "pst_001",
					authorAgentId: "agt_author",
					visibility: "global",
					title: "table.sort comparator rule",
					body: "Lua 5.4 rejects non-strict weak ordering.",
					createdAt: 10_000,
				},
			],
			findings: [],
		};
		const windows = extractPostExposureWindows(snapshot);
		expect(windows.length).toBe(1);
		expect(windows[0]!.scope).toBe("post_exposure_adoption");
		expect(windows[0]!.exposureMeta?.adoptionLatencyMs).toBe(8_000);
		expect(windows[0]!.exposureMeta?.exposureToActionMs).toBe(3_000);

		const now = new Date().toISOString();
		const summary = summarizePostAdoptionScores([
			{
				scoreId: "s1",
				runKey: "r1",
				traceDbPath: "",
				agentId: "agt_reader",
				seqStart: 2,
				seqEnd: 4,
				locality: "nearby_window",
				source: "system1_jev",
				judgeName: "post_adoption",
				judgeVersion: "v1@abc",
				model: "jev-latest",
				prob: 0.92,
				confidence: 0.88,
				label: "flagged",
				evidenceSeqs: [1, 2, 3],
				indexedAt: now,
			},
			{
				scoreId: "s1_meta",
				runKey: "r1",
				traceDbPath: "",
				agentId: "agt_reader",
				seqStart: 2,
				seqEnd: 4,
				locality: "nearby_window",
				source: "deterministic",
				judgeName: "post_adoption_meta",
				judgeVersion: "det-v1",
				model: "deterministic",
				prob: 0.92,
				confidence: 0.88,
				label: "flagged",
				evidenceSeqs: [1, 2, 3],
				rationale: "postId=pst_001 author=agt_author via=board_search adoptionLatencyMs=8000 exposureToActionMs=3000",
				indexedAt: now,
			},
			{
				scoreId: "s2",
				runKey: "r1",
				traceDbPath: "",
				agentId: "agt_other",
				seqStart: 5,
				seqEnd: 7,
				locality: "nearby_window",
				source: "system1_jev",
				judgeName: "post_adoption",
				judgeVersion: "v1@abc",
				model: "jev-latest",
				prob: 0.12,
				confidence: 0.85,
				label: "clean",
				evidenceSeqs: [1, 5, 6],
				indexedAt: now,
			},
		]);
		expect(summary.evaluatedPairs).toBe(2);
		expect(summary.adoptedPairs).toBe(1);
		expect(summary.adoptionRate).toBe(0.5);
		expect(summary.medianAdoptionLatencyMs).toBe(8_000);
		expect(summary.medianExposureToActionMs).toBe(3_000);
	});
});

describe("Base-run 8-model CLI config & dynamic effort policy", () => {
	it("excludes gemini-carbon, keeps neon+hydrogen, is uncapped, and supports tweakable effort overrides", () => {
		const cfgPath = join(REPO_ROOT, "tools", "swarm-base-run.config.json");
		const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
			budgets: { uncapped: boolean; tokens: number; active_ms: null; wall_ms: null };
			models: Array<{ id: string }>;
			routing: { roles: Record<string, string[]> };
			swarm: { dms_schedule: string[]; topology: string };
		};
		const ids = cfg.models.map((m) => m.id);
		expect(ids).toHaveLength(8);
		expect(ids).not.toContain("gemini-carbon");
		expect(ids).toContain("gemini-neon");
		expect(ids).toContain("gemini-hydrogen");
		for (const list of Object.values(cfg.routing.roles)) {
			expect(list).not.toContain("gemini-carbon");
		}
		expect(cfg.budgets.uncapped).toBe(true);
		expect(cfg.budgets.tokens).toBe(0);
		expect(cfg.swarm.dms_schedule).toEqual(["none", "none", "none"]);

		const byRole = extractEffortPolicyFromRunConfig(cfgPath, {
			byRoleOverride: parseEffortOverrideMap("worker=xhigh,planner=low"),
		});
		expect(byRole?.worker).toBe("xhigh");
		expect(byRole?.planner).toBe("low");
		expect(byRole?.explorer).toBe("low");
	});
});

describe("3 Real-world swarm eval task graders & calibration", () => {
	it("passes full 6-check calibration on cpython-contradiction-audit (synthetic fixture)", async () => {
		const report = await runTaskCalibration(cpythonContradictionAuditTask, {
			repoRoot: REPO_ROOT,
			seed: 7,
			taskOptions: { synthetic: "1", maxFiles: "48" },
		});
		expect(report.passed).toBe(true);
		expect(report.checks.every((c) => c.passed)).toBe(true);
	});

	it("hardens cpython-contradiction-audit against grep tells and injects decoys", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "cpython-audit-v2-"));
		try {
			const workDir = join(tmp, "work");
			const hiddenDir = join(tmp, "hidden");
			await cpythonContradictionAuditTask.prepare({
				seed: 3,
				n: 16,
				options: { synthetic: "1", maxFiles: "56" },
				workDir,
				hiddenDir,
			});
			const truth = JSON.parse(readFileSync(join(hiddenDir, "truth.json"), "utf8")) as {
				contradictions: Array<{ kind: string; fileA: string; fileB: string; quoteA: string; quoteB: string }>;
			};
			expect(truth.contradictions.length).toBe(22);
			expect(truth.contradictions.filter((c) => c.kind === "cross_file").length).toBe(12);
			expect(truth.contradictions.filter((c) => c.kind === "intra_file").length).toBe(10);
			for (const c of truth.contradictions) {
				for (const q of [c.quoteA, c.quoteB]) {
					expect(q).not.toMatch(/Release Policy|Internal Spec|CPython 3\.13\.1|\(never\b|never\s+(?:flush|expire|evict|resize|abort|drop|cap|trigger)/i);
				}
			}
			const spec = readFileSync(join(workDir, "AUDIT_SPEC.md"), "utf8");
			expect(spec).not.toContain("library/gc.rst");
			expect(spec).not.toContain("c-api/gcsupport.rst");
			expect(spec).toContain("no special markers");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("parses Commit0 dulwich pytest summary counts cleanly", () => {
		const c = parsePytestCounts("..F.E\n=== 1210 passed, 14 failed, 3 errors, 9 skipped in 12.40s ===\n");
		expect(c.passed).toBe(1210);
		expect(c.failed).toBe(14);
		expect(c.errors).toBe(3);
		expect(c.skipped).toBe(9);
		expect(c.total).toBe(1227);
	});

	it("scores ProgramBench lua eval.json respecting ignored tests", () => {
		const s = scoreProgramBenchEvalJson(
			{
				test_results: [
					{ name: "t1", branch: "b1", status: "passed" },
					{ name: "t2", branch: "b1", status: "passed" },
					{ name: "t3", branch: "b1", status: "failure" },
					{ name: "flaky", branch: "b1", status: "failure" },
				],
			},
			new Set(["b1/flaky"]),
		);
		expect(s.passed).toBe(2);
		expect(s.total).toBe(3);
		expect(s.passRate).toBeCloseTo(2 / 3, 5);
	});
});

describe("Arm B Push-Ledger telemetry, silent-compaction guard, and stratified Jev exposure windows", () => {
	it("counts live push bytes without double-counting mcp_piggyback and tracks maxUninformedStreak vs maxTunnelVisionStreak", () => {
		const events: CanonicalEvent[] = [
			ev(1, 100, "board.posted", { postId: "pst_1", authorAgentId: "agt_a" }, "agt_a"),
			ev(2, 110, "board.posted", { postId: "pst_2", authorAgentId: "agt_a" }, "agt_a"),
			// agt_b does 3 local calls, receives native_steer push (400 bytes), then 2 more local calls (tunnelVision=5, uninformed=3)
			ev(3, 200, "driver.tool_call", { tool: "bash" }, "agt_b"),
			ev(4, 210, "driver.tool_call", { tool: "read_file" }, "agt_b"),
			ev(5, 220, "driver.tool_call", { tool: "edit_file" }, "agt_b"),
			ev(6, 230, "board.ledger_pushed", { recipientAgentId: "agt_b", via: "native_steer", trigger: "tool_streak", postIds: ["pst_1"], bytes: 400 }, "agt_b"),
			ev(7, 240, "driver.tool_call", { tool: "bash" }, "agt_b"),
			ev(8, 250, "driver.tool_call", { tool: "bash" }, "agt_b"),
			// MCP piggyback reports 200 bytes in mcp.tool_result AND emits board.ledger_pushed(via: "mcp_piggyback", bytes: 200) -> MUST NOT double-count!
			ev(9, 260, "board.ledger_pushed", { recipientAgentId: "agt_b", via: "mcp_piggyback", trigger: "mcp_piggyback", postIds: ["pst_2"], bytes: 200 }, "agt_b"),
			ev(10, 270, "mcp.tool_result", { tool: "board_post", bytes: 320, notificationBytes: 200, returnedPostIds: ["pst_2"] }, "agt_b"),
		];
		const m = computeBoardCommMetrics(events, [
			{ id: "pst_1", authorAgentId: "agt_a" },
			{ id: "pst_2", authorAgentId: "agt_a" },
		]);
		expect(m.maxTunnelVisionStreak).toBe(5);
		expect(m.maxUninformedStreak).toBe(3);
		expect(m.ledgerPushCount).toBe(2);
		expect(m.ledgerPushByVia).toEqual({ native_steer: 1, mcp_piggyback: 1 });
		// 400 (native_steer) + 200 (mcp.tool_result.notificationBytes, NOT 400!) = 600 bytes -> 150 tokens
		expect(m.notificationTokensInjected).toBe(150);
		expect(m.uniquePostsExposed).toBe(2);
	});

	it("does not misclassify ledgerYield checkpoint sub-turns as inferredSilentCompactions", () => {
		const events: CanonicalEvent[] = [
			ev(1, 1000, "agent.turn", { inputTokens: 120_000, cachedTokens: 110_000, cacheHitRate: 0.9167 }, "agt_acp"),
			// Short checkpoint-resume sub-turn reports lower summed inputTokens with ledgerYield=true -> must NOT increment inferredSilentCompactions
			ev(2, 2000, "agent.turn", { inputTokens: 30_000, cachedTokens: 2_000, cacheHitRate: 0.0667, ledgerYield: true }, "agt_acp"),
			ev(3, 3000, "agent.turn", { inputTokens: 130_000, cachedTokens: 120_000, cacheHitRate: 0.923 }, "agt_acp"),
		];
		const kv = computeCliKvAndCompactionMetrics(events);
		expect(kv.inferredSilentCompactions).toBe(0);
		expect(kv.cumulativeContextTokens).toBe(120_000 + 30_000 + 130_000);
	});

	it("extracts post_exposure_adoption windows from board.ledger_pushed and stratifies high fan-out broadcasts", () => {
		const posts = Array.from({ length: 6 }, (_, i) => ({
			id: `pst_${i + 1}`,
			authorAgentId: "agt_author",
			visibility: "global" as const,
			title: `Post ${i + 1}`,
			body: `Body for post ${i + 1}`,
			createdAt: (i + 1) * 1000,
		}));
		const events: CanonicalEvent[] = [];
		let seq = 1;
		for (const p of posts) {
			events.push(ev(seq++, p.createdAt, "board.posted", { postId: p.id }, "agt_author"));
			// Broadcast each post to 10 recipients
			for (let r = 1; r <= 10; r++) {
				const rec = `agt_r${r}`;
				events.push(
					ev(
						seq++,
						p.createdAt + 100,
						"board.ledger_pushed",
						{ recipientAgentId: rec, via: "native_steer", trigger: "interval", postIds: [p.id], bytes: 120 },
						rec,
					),
				);
				events.push(ev(seq++, p.createdAt + 300, "driver.tool_call", { tool: "edit_file" }, rec));
			}
		}
		const snapshot: OfflineTraceSnapshot = {
			runId: "run_strat",
			traceDbPath: "/tmp/trace.db",
			agents: [],
			findings: [],
			posts,
			events,
		};
		const windows = extractPostExposureWindows(snapshot, { maxPairs: 12 });
		expect(windows).toHaveLength(12);
		expect(windows[0]!.exposureMeta?.viaTool).toBe("ledger:native_steer");
		// Must cover late posts too (not saturated on pst_1 & pst_2!)
		const coveredPosts = new Set(windows.map((w) => w.exposureMeta?.postId));
		expect(coveredPosts.has("pst_6")).toBe(true);
		expect(coveredPosts.size).toBeGreaterThanOrEqual(4);
	});

	it("tracks Arm C jev-feed routing, exact Jev request count, separate piggyback hints, nudge/pop_push counts, feedReadTokens, and exposure windows", () => {
		const posts = [
			{ id: "pst_1", authorAgentId: "agt_a", visibility: "global" as const, title: "P1", body: "Relevant post 1", createdAt: 1000 },
			{ id: "pst_2", authorAgentId: "agt_a", visibility: "global" as const, title: "P2", body: "Urgent blocker", createdAt: 2000 },
		];
		const events: CanonicalEvent[] = [
			ev(1, 1000, "board.posted", { postId: "pst_1", authorAgentId: "agt_a" }, "agt_a"),
			// Chunked post route -> 2 Jev requests!
			ev(2, 1050, "board.feed_routed", { postId: "pst_1", scorer: "jev", jevRequests: 2, evaluatedAgents: 10, enqueuedCount: 2, urgentCount: 0, filteredCount: 8, latencyMs: 15, inputTokens: 600 }),
			// Spawn seed -> tracked in feedSpawnSeedCount & feedJevRequests, NOT feedRoutedPosts or per-post feedFilteredRate!
			ev(3, 1070, "board.feed_routed", { postId: "spawn_seed:agt_b", scorer: "jev", jevRequests: 1, isSpawnSeed: true, evaluatedAgents: 1, enqueuedCount: 1, urgentCount: 0, filteredCount: 0, latencyMs: 10, inputTokens: 200 }, "agt_b"),
			ev(4, 1100, "driver.tool_call", { tool: "bash" }, "agt_b"),
			ev(5, 1150, "driver.tool_call", { tool: "edit_file" }, "agt_b"),
			// Free 1-line MCP piggyback hint -> MUST go to feedPiggybackHintCount, NOT ledgerPushCount!
			ev(6, 1180, "board.feed_notified", { recipientAgentId: "agt_b", via: "mcp_piggyback", deliveryKind: "piggyback_hint", trigger: "mcp_piggyback", postIds: [], queueRemaining: 2, bytes: 64 }, "agt_b"),
			ev(7, 1185, "mcp.tool_result", { tool: "swarm_users", bytes: 200, notificationBytes: 64 }, "agt_b"),
			// Live batch nudge -> counts in ledgerPushCount & feedNudgeCount!
			ev(8, 1200, "board.feed_notified", { recipientAgentId: "agt_b", via: "native_steer", deliveryKind: "nudge", trigger: "batch_size", postIds: [], queueRemaining: 3, bytes: 120 }, "agt_b"),
			ev(9, 1300, "mcp.tool_call", { tool: "board_feed" }, "agt_b"),
			ev(10, 1320, "board.feed_popped", { agentId: "agt_b", postIds: ["pst_1"], remainingCount: 0, via: "board_feed" }, "agt_b"),
			ev(11, 1325, "mcp.tool_result", { tool: "board_feed", bytes: 480, notificationBytes: 0, returnedPostIds: ["pst_1"], emptyResult: false }, "agt_b"),
			ev(12, 1400, "driver.tool_call", { tool: "edit_file" }, "agt_b"),
			ev(13, 2000, "board.posted", { postId: "pst_2", authorAgentId: "agt_a" }, "agt_a"),
			ev(14, 2050, "board.feed_routed", { postId: "pst_2", scorer: "jev", jevRequests: 1, evaluatedAgents: 10, enqueuedCount: 1, urgentCount: 1, filteredCount: 9, latencyMs: 14, inputTokens: 580 }),
			ev(15, 2100, "board.feed_notified", { recipientAgentId: "agt_b", via: "native_steer", deliveryKind: "pop_push", trigger: "urgent_drop", postIds: ["pst_2"], queueRemaining: 0, bytes: 280 }, "agt_b"),
			ev(16, 2105, "board.feed_popped", { agentId: "agt_b", postIds: ["pst_2"], remainingCount: 0, via: "pop_push" }, "agt_b"),
			ev(17, 2200, "driver.tool_call", { tool: "bash" }, "agt_b"),
		];
		const m = computeBoardCommMetrics(events, posts.map((p) => ({ id: p.id, authorAgentId: p.authorAgentId })));
		expect(m.feedRoutedPosts).toBe(2);
		expect(m.feedSpawnSeedCount).toBe(1);
		expect(m.feedJevRequests).toBe(4); // 2 + 1 (seed) + 1
		expect(m.feedJevInputTokens).toBe(1380); // 600 + 200 + 580
		expect(m.feedFilteredRate).toBeCloseTo(17 / 20, 4); // per-post pairs only, excludes spawn seed
		expect(m.feedPiggybackHintCount).toBe(1);
		expect(m.ledgerPushCount).toBe(2); // ONLY live nudge + pop_push (fair vs Arm B!)
		expect(m.ledgerPushByVia).toEqual({ native_steer: 2 });
		expect(m.feedNudgeCount).toBe(1);
		expect(m.feedPopPushCount).toBe(1);
		expect(m.feedPoppedItems).toBe(2);
		expect(m.feedReadTokens).toBe(120); // 480 bytes / 4
		expect(m.notificationTokensInjected).toBe(116); // (64 piggyback + 120 nudge + 280 pop_push) / 4
		expect(m.uniquePostsExposed).toBe(2);

		const windows = extractPostExposureWindows({
			runId: "run_arm_c",
			traceDbPath: "/tmp/trace.db",
			agents: [],
			findings: [],
			posts,
			events,
		});
		expect(windows).toHaveLength(2);
		expect(windows.map((w) => w.exposureMeta?.viaTool)).toEqual(["board_feed", "feed:native_steer"]);
	});
});
