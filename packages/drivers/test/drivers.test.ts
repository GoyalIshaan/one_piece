import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventBus, MemoryStore, Redactor, type WorkerDriver } from "@one-piece/core";
import {
	AgyAcpDriver,
	buildCliEnv,
	ClaudeCliDriver,
	classifyQuotaError,
	CodexAppServerDriver,
	CodexExecDriver,
	DriverQuotaRouter,
	GeminiCliDriver,
	GrokAcpDriver,
	GrokCliDriver,
	killProcessTree,
	maybeCompactSession,
	normalizeStrictJsonSchema,
	prepareCleanCodexHome,
	prepareCleanGrokHome,
} from "../src/index.ts";

function makeFakeBinary(dir: string, name: string, jsBody: string): string {
	const path = join(dir, name);
	writeFileSync(path, `#!/usr/bin/env node\n${jsBody}\n`, "utf8");
	chmodSync(path, 0o755);
	return path;
}

describe("drivers & 3-class quota classification", () => {
	it("classifies Class 1 transient, Class 2 window exhausted, and Class 3 hard auth errors", () => {
		expect(classifyQuotaError("HTTP 429 Too Many Requests: try again in 5s")?.kind).toBe("transient_rpm");
		expect(classifyQuotaError("Error: 5-hour usage limit reached, resets in 45 min")?.kind).toBe("window_exhausted");
		expect(classifyQuotaError("RESOURCE_EXHAUSTED: limit: 0")?.kind).toBe("window_exhausted");
		expect(classifyQuotaError("HTTP 403 Forbidden: This credential is only authorized for use with Claude Code")?.kind).toBe("hard_auth_or_cap");
		expect(classifyQuotaError("Weekly quota cap exhausted")?.kind).toBe("hard_auth_or_cap");
		expect(
			classifyQuotaError(
				"You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 31st, 2099 9:13 PM.",
			)?.kind,
		).toBe("hard_auth_or_cap");
		expect(classifyQuotaError("This client is no longer supported for Gemini Code Assist for individuals")?.kind).toBe("hard_auth_or_cap");
		expect(classifyQuotaError("The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account. (model_not_found)")?.kind).toBe("hard_auth_or_cap");
		expect(classifyQuotaError("SyntaxError in foo.ts")).toBeUndefined();
	});

	it("drives CodexAppServerDriver (initialize, thread/start, turn/start, turn/steer)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-codex-"));
		try {
			const fakeCodex = makeFakeBinary(
				dir,
				"fake-codex",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				let steered = "";
				rl.on("line", (line) => {
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
					} else if (msg.method === "thread/start") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr-123" } } }));
					} else if (msg.method === "turn/start") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-1" } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "turn-1" } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "codex-ok:" + (process.env.OPENAI_API_KEY || "sub") } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "turn-1", status: "completed", usage: { input_tokens: 100, output_tokens: 20 } } } }));
					} else if (msg.method === "turn/steer") {
						steered = msg.params.input[0].text;
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { steered } }));
					}
				});
				`,
			);
			process.env.OPENAI_API_KEY = "should-be-stripped";
			const drv = new CodexAppServerDriver({ id: "codex", kind: "codex-app-server", binary: fakeCodex, subscriptionMode: true });
			const sess = await drv.spawn({ runId: "r1", agentId: "a1", role: "worker", workspace: dir });
			const res = await sess.runTurn("hello");
			expect(res.status).toBe("completed");
			expect(res.finalText).toBe("codex-ok:sub");
			expect(res.sessionId).toBe("thr-123");
			expect(res.usage?.inputTokens).toBe(100);
			await sess.close();
		} finally {
			delete process.env.OPENAI_API_KEY;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drives GrokCliDriver with --no-subagents --no-plan --no-memory and .grok/config.toml MCP injection", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-grok-"));
		try {
			const fakeGrok = makeFakeBinary(
				dir,
				"fake-grok",
				`
				const args = process.argv.slice(2);
				const hasDisable = args.includes("--no-subagents") && args.includes("--no-plan") && args.includes("--no-memory");
				console.log(JSON.stringify({ type: "assistant", session_id: "grok-s1", text: "grok:" + hasDisable + ":" + (process.env.XAI_API_KEY || "sub") }));
				console.log(JSON.stringify({ type: "result", session_id: "grok-s1", usage: { input_tokens: 50, output_tokens: 10 } }));
				`,
			);
			process.env.XAI_API_KEY = "strip-me";
			const drv = new GrokCliDriver({ id: "grok", kind: "grok-cli", binary: fakeGrok, subscriptionMode: true });
			const sess = await drv.spawn({
				runId: "r1",
				agentId: "a1",
				role: "worker",
				workspace: dir,
				mcp: { url: "http://127.0.0.1:9999/mcp", token: "tok123", serverName: "swarm" },
			});
			const res = await sess.runTurn("fix bug");
			expect(res.status).toBe("completed");
			expect(res.finalText).toBe("grok:true:sub");
			expect(existsSync(join(dir, ".grok", "config.toml"))).toBe(true);
			expect(readFileSync(join(dir, ".grok", "config.toml"), "utf8")).toContain("http://127.0.0.1:9999/mcp");
			await sess.close();
		} finally {
			delete process.env.XAI_API_KEY;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drives GeminiCliDriver (headless stream-json & ACP) with .gemini/settings.json injection", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-gemini-"));
		try {
			const fakeGemini = makeFakeBinary(
				dir,
				"fake-gemini",
				`
				console.log(JSON.stringify({ type: "init", session_id: "gem-42", model: "gemini-2.5-pro" }));
				console.log(JSON.stringify({ type: "message", role: "assistant", content: "gemini-ok:" + (process.env.GEMINI_API_KEY || "oauth") }));
				console.log(JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 80, output_tokens: 15 } }));
				`,
			);
			process.env.GEMINI_API_KEY = "strip-me";
			const drv = new GeminiCliDriver({ id: "gemini", kind: "gemini-cli", binary: fakeGemini, subscriptionMode: true });
			const sess = await drv.spawn({
				runId: "r1",
				agentId: "a1",
				role: "worker",
				workspace: dir,
				mcp: { url: "http://127.0.0.1:8888/mcp", token: "gtok", serverName: "swarm" },
			});
			const res = await sess.runTurn("audit repo");
			expect(res.status).toBe("completed");
			expect(res.sessionId).toBe("gem-42");
			expect(res.finalText).toBe("gemini-ok:oauth");
			expect(readFileSync(join(dir, ".gemini", "settings.json"), "utf8")).toContain("http://127.0.0.1:8888/mcp");
			await sess.close();
		} finally {
			delete process.env.GEMINI_API_KEY;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("marks Class 2 COOLDOWN and Class 3 DRAINED (0 retries) on DriverQuotaRouter with cross-provider avoidance", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-q-"));
		try {
			const bus = new EventBus(new MemoryStore(), new Redactor());
			const d1 = new CodexExecDriver({ id: "codex", kind: "codex-exec", binary: "codex" });
			const d2 = new GrokCliDriver({ id: "grok", kind: "grok-cli", binary: "grok" });
			const router = new DriverQuotaRouter({
				drivers: [
					{ driver: d1, config: { id: "codex", kind: "codex-exec" } },
					{ driver: d2, config: { id: "grok", kind: "grok-cli" } },
				],
				roles: { worker: ["codex", "grok"], reviewer: ["codex", "grok"] },
				bus,
				runId: "r1",
			});

			// Cross-provider reviewer avoidance picks grok when avoiding codex
			const rev = await router.acquireForRole("reviewer", { avoidDrivers: ["codex"] });
			expect(rev.driver.id).toBe("grok");
			rev.release();

			// Class 3 drains codex permanently; next acquire must pick grok
			router.reportQuotaError("codex", { kind: "hard_auth_or_cap", reason: "403", raw: "403" });
			const next = await router.acquireForRole("worker");
			expect(next.driver.id).toBe("grok");
			next.release();
			expect(router.status().find((s) => s.driverId === "codex")?.state).toBe("drained");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drives GrokAcpDriver over ACP stdio with session/new HTTP MCP injection and turn_completed usage", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-grok-acp-"));
		try {
			const fakeGrok = makeFakeBinary(
				dir,
				"fake-grok-acp",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				let sawMcpUrl = "";
				rl.on("line", (line) => {
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
					} else if (msg.method === "session/new") {
						sawMcpUrl = msg.params.mcpServers?.[0]?.url || "";
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "grok-acp-1", models: { currentModelId: "grok-4.7" } } }));
					} else if (msg.method === "session/prompt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "grok-acp-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grok-acp:" + sawMcpUrl + ":" + (process.env.GROK_SUBAGENTS || "") + ":" + (process.env.XAI_API_KEY || "sub") } } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: "grok-acp-1", update: { sessionUpdate: "turn_completed", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedReadTokens: 60 } } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", _meta: { modelId: "grok-4.7" } } }));
					}
				});
				`,
			);
			process.env.XAI_API_KEY = "strip-me";
			const drv = new GrokAcpDriver({ id: "grok", kind: "grok-acp", binary: fakeGrok, subscriptionMode: true });
			const sess = await drv.spawn({
				runId: "r1",
				agentId: "a1",
				role: "worker",
				workspace: dir,
				mcp: { url: "http://127.0.0.1:7777/mcp", token: "tok", serverName: "swarm", toolNames: ["board_publish"] },
			});
			const res = await sess.runTurn("do work");
			expect(res.status).toBe("completed");
			expect(res.sessionId).toBe("grok-acp-1");
			expect(res.model).toBe("grok-4.7");
			expect(res.finalText).toBe("grok-acp:http://127.0.0.1:7777/mcp:0:sub");
			expect(res.usage?.inputTokens).toBe(120);
			expect(res.usage?.cachedTokens).toBe(60);
			await sess.close();
		} finally {
			delete process.env.XAI_API_KEY;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("settles Grok ACP's in-flight prompt when the provider closes stdin before cancellation", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-grok-closed-stdin-"));
		const ready = Promise.withResolvers<void>();
		const binary = makeFakeBinary(dir, "fake-grok-closed-stdin", `
			const rl = require("node:readline").createInterface({ input: process.stdin });
			const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
			rl.on("line", (line) => {
				const msg = JSON.parse(line);
				if (msg.method === "initialize") reply(msg.id, { protocolVersion: 1 });
				if (msg.method === "session/new") reply(msg.id, { sessionId: "broken-pipe" });
				if (msg.method === "session/prompt") {
					rl.close();
					process.stdin.destroy();
					require("node:fs").closeSync(0);
					console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pipe closed" } }
					} }));
					setInterval(() => {}, 1_000);
				}
			});
		`);
		const driver = new GrokAcpDriver({ id: "grok", kind: "grok-acp", binary, cleanWorkerEnv: false });
		try {
			const session = await driver.spawn({
				runId: "r1", agentId: "a1", role: "worker", workspace: dir,
				onActivity: (event) => {
					if (event.type === "text" && event.delta === "pipe closed") ready.resolve();
				},
			});
			try {
				const turn = session.runTurn("do work", { timeoutMs: 2_000 });
				await Promise.race([ready.promise, turn.then(() => { throw new Error("Provider closed before the test write"); })]);
				await session.interrupt!();
				expect(await turn).toMatchObject({
					status: "failed", finalText: "pipe closed", error: expect.stringMatching(/EPIPE|stdin closed/),
				});
			} finally {
				await session.close();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("drives AgyAcpDriver over ACP stdio with session/new HTTP MCP injection and model selection", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-agy-acp-"));
		try {
			const fakeAgy = makeFakeBinary(
				dir,
				"fake-agy",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				let sawMcpUrl = "";
				let selectedModel = "";
				rl.on("line", (line) => {
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
					} else if (msg.method === "session/new") {
						sawMcpUrl = msg.params.mcpServers?.[0]?.url || "";
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-s1" } }));
					} else if (msg.method === "session/set_model") {
						selectedModel = msg.params.modelId;
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
					} else if (msg.method === "session/prompt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy:" + selectedModel + ":" + sawMcpUrl } } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 210, outputTokens: 40, cachedReadTokens: 50, thoughtTokens: 15, totalTokens: 250 } } }));
					}
				});
				`,
			);
			const drv = new AgyAcpDriver({ id: "agy", kind: "agy-acp", binary: fakeAgy, model: "gemini-3.8-flash-medium" });
			const sess = await drv.spawn({
				runId: "r1",
				agentId: "a1",
				role: "worker",
				workspace: dir,
				mcp: { url: "http://127.0.0.1:6666/mcp", token: "tok", serverName: "swarm" },
			});
			const res = await sess.runTurn("check");
			expect(res.status).toBe("completed");
			expect(res.sessionId).toBe("agy-s1");
			expect(res.model).toBe("gemini-3.8-flash-medium");
			expect(res.finalText).toBe("agy:gemini-3.8-flash-medium:http://127.0.0.1:6666/mcp");
			expect(res.usage?.inputTokens).toBe(210);
			expect(res.usage?.reasoningTokens).toBe(15);
			expect(res.usage?.totalTokens).toBe(250);
			await sess.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("prepares isolated clean CODEX_HOME and GROK_HOME with auth symlinks and disabled ambient bloat", () => {
		const dir = mkdtempSync(join(tmpdir(), "op-cli-homes-"));
		try {
			const fakeCodexSrc = join(dir, "src-codex");
			const fakeGrokSrc = join(dir, "src-grok");
			const cleanCodex = join(dir, "clean-codex");
			const cleanGrok = join(dir, "clean-grok");
			mkdirSync(fakeCodexSrc, { recursive: true });
			mkdirSync(fakeGrokSrc, { recursive: true });
			writeFileSync(join(fakeCodexSrc, "auth.json"), '{"token":"codex-ok"}', "utf8");
			writeFileSync(join(fakeCodexSrc, "config.toml"), 'model = "gpt-6.2-sol"\n[mcp_servers.robinhood]\nurl = "https://bad"\n', "utf8");
			writeFileSync(join(fakeGrokSrc, "auth.json"), '{"token":"grok-ok"}', "utf8");

			const cDir = prepareCleanCodexHome({ baseDir: cleanCodex, sourceCodexDir: fakeCodexSrc });
			const cCfg = readFileSync(join(cDir, "config.toml"), "utf8");
			expect(cCfg).toContain('model = "gpt-6.2-sol"');
			expect(cCfg).toContain("enabled = false");
			expect(cCfg).not.toContain("robinhood");
			expect(readFileSync(join(cDir, "auth.json"), "utf8")).toContain("codex-ok");

			const gDir = prepareCleanGrokHome({ baseDir: cleanGrok, sourceGrokDir: fakeGrokSrc });
			const gCfg = readFileSync(join(gDir, "config.toml"), "utf8");
			expect(gCfg).toContain("[compat.claude]");
			expect(gCfg).toContain("[compat.cursor]");
			expect(gCfg).toContain("skills = false");
			expect(readFileSync(join(gDir, "auth.json"), "utf8")).toContain("grok-ok");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("applies watermark micro-compaction with artifact spillover, structured anchor preserving failed approaches, and signals Tier 2 handoff", () => {
		const spilled: Array<{ label: string; content: string }> = [];
		const messages: any[] = [
			{ role: "user", content: [{ type: "text", text: "Solve subtle parser bug" }] },
			{ role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: "AssertionError: empty string token failed\n" + "x".repeat(4000) }] },
			{ role: "assistant", content: [{ type: "text", text: "Tried regex split, failed on empty tokens" }] },
			...Array.from({ length: 8 }, (_, i) => ({
				role: i % 2 === 0 ? "toolResult" : "assistant",
				toolName: "bash",
				content: [{ type: "text", text: `turn ${i}: ` + "y".repeat(2500) }],
			})),
		];

		// Below watermark -> zero mutation (preserves KV cache!)
		const noop = maybeCompactSession({
			messages,
			systemPrompt: "static",
			contextWindow: 100_000,
			compactionCount: 0,
		});
		expect(noop.compacted).toBeUndefined();
		expect(noop.needsHandoff).toBe(false);

		// First watermark -> micro-compacts old large tool outputs into artifacts
		const first = maybeCompactSession({
			messages,
			systemPrompt: "static",
			contextWindow: 8_000,
			compactionCount: 0,
			policy: {
				watermarkFraction: 0.7,
				keepRecentTurns: 4,
				minPruneBytes: 512,
				maxCompactionsBeforeHandoff: 2,
				spillArtifact: (label, content) => {
					spilled.push({ label, content });
					return { id: `art-${spilled.length}`, sha256: "abcdef1234567890" };
				},
			},
		});
		expect(first.compacted?.strategy).toBe("micro");
		expect(first.compactionCount).toBe(1);
		expect(first.needsHandoff).toBe(false);
		expect(spilled.length).toBeGreaterThan(0);

		// Second watermark -> escalates to structured anchor preserving failed approaches, pinned checklist, and signals Tier 2 handoff
		const second = maybeCompactSession({
			messages: first.messages,
			systemPrompt: "static",
			contextWindow: 3_000,
			compactionCount: first.compactionCount,
			policy: {
				watermarkFraction: 0.7,
				keepRecentTurns: 4,
				maxCompactionsBeforeHandoff: 2,
				pinnedChecklist: ["Pass all parser edge tests", "Keep changes inside src/parser.ts"],
			},
		});
		expect(second.compacted?.strategy).toBe("anchor");
		expect(second.compactionCount).toBe(2);
		expect(second.needsHandoff).toBe(true);
		const anchorText = (second.messages[0] as any).content[0].text;
		expect(anchorText).toContain("Failed Approaches");
		expect(anchorText).toContain("AssertionError");
		expect(anchorText).toContain("Pinned Acceptance Checklist (DO NOT DROP)");
		expect(anchorText).toContain("Pass all parser edge tests");
		expect(anchorText).toContain("Keep changes inside src/parser.ts");
		// Never split leaving an orphaned toolResult at recent[0] (would cause HTTP 400 on LLM APIs)
		expect((second.messages[1] as any).role).not.toBe("toolResult");
	});

	it("routes by minTier/maxTier cleanly and falls back gracefully on single-tier pools", async () => {
		const mkFake = (id: string) => ({
			id,
			kind: "codex-exec" as const,
			capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema: false, supportsMcpHttp: false },
			async healthCheck() {
				return { ok: true as const, driverId: id, kind: "codex-exec" as const };
			},
			async spawn() {
				return { driverId: id, async runTurn() { return { status: "completed" as const, finalText: "ok" }; }, async close() {} };
			},
		});

		const router = new DriverQuotaRouter({
			drivers: [
				{ driver: mkFake("fast"), config: { id: "fast", kind: "codex-exec", tier: "sidekick" } },
				{ driver: mkFake("std"), config: { id: "std", kind: "codex-exec", tier: "standard" } },
				{ driver: mkFake("big"), config: { id: "big", kind: "codex-exec", tier: "frontier" } },
			],
			roles: { default: ["fast", "std", "big"] },
		});

		expect(router.getDriverTier("fast")).toBe("sidekick");
		expect(router.getDriverTier("big")).toBe("frontier");

		const selSidekick = await router.acquireForRole("explorer", { maxTier: "sidekick" });
		expect(selSidekick.driver.id).toBe("fast");
		selSidekick.release();

		const selFrontier = await router.acquireForRole("worker", { minTier: "frontier" });
		expect(selFrontier.driver.id).toBe("big");
		selFrontier.release();

		// Single-tier pool gracefully falls back when frontier is requested
		const singleRouter = new DriverQuotaRouter({
			drivers: [{ driver: mkFake("only"), config: { id: "only", kind: "codex-exec", tier: "sidekick" } }],
			roles: { default: ["only"] },
		});
		const fallback = await singleRouter.acquireForRole("worker", { minTier: "frontier" });
		expect(fallback.driver.id).toBe("only");
		fallback.release();
	});

	it("never hold-and-wait deadlocks when spawning N concurrent workers equal to aggregate multi-driver capacity", async () => {
		const mkFake = (id: string) => ({
			id,
			kind: "codex-exec" as const,
			capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema: false, supportsMcpHttp: false },
			healthCheck: async () => ({ ok: true as const, driverId: id, kind: "codex-exec" as const }),
			spawn: async () => ({ driverId: id, runTurn: async () => ({ status: "completed" as const, finalText: "" }), close: async () => {} }),
		});

		const router = new DriverQuotaRouter({
			drivers: [
				{ driver: mkFake("codex"), config: { id: "codex", kind: "codex-exec", maxConcurrent: 2 } },
				{ driver: mkFake("gemini"), config: { id: "gemini", kind: "codex-exec", maxConcurrent: 2 } },
			],
			roles: { default: ["codex", "gemini"] },
		});

		// Repeatedly acquire 4 simultaneous permits across 2x2 capacity (would previously deadlock whenever rotation picked 3+ on one driver!)
		for (let round = 0; round < 50; round++) {
			const ac = new AbortController();
			const timer = setTimeout(() => ac.abort(new Error("deadlock")), 500);
			try {
				const sels = await Promise.all(
					Array.from({ length: 4 }, () => router.acquireForRole("worker", { signal: ac.signal })),
				);
				const counts = sels.reduce<Record<string, number>>((acc, s) => {
					acc[s.driver.id] = (acc[s.driver.id] ?? 0) + 1;
					return acc;
				}, {});
				expect(counts.codex).toBe(2);
				expect(counts.gemini).toBe(2);
				for (const s of sels) s.release();
			} finally {
				clearTimeout(timer);
			}
		}

		// Also verify 2-worker waves ALWAYS split 1+1 across 2 equal-weight providers (least-loaded diversity, RSI-7)
		for (let round = 0; round < 20; round++) {
			const [a, b] = await Promise.all([router.acquireForRole("worker"), router.acquireForRole("worker")]);
			expect(new Set([a.driver.id, b.driver.id]).size).toBe(2);
			a.release();
			b.release();
		}

		// Verify requireOutputSchema prefers supportsOutputSchema=true drivers and gracefully falls back when none exist (RSI-8)
		const mkSchemaDrv = (id: string, supportsOutputSchema: boolean) => ({
			id,
			kind: "codex-exec" as const,
			capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema, supportsMcpHttp: false },
			healthCheck: async () => ({ ok: true as const, driverId: id, kind: "codex-exec" as const }),
			spawn: async () => ({ driverId: id, runTurn: async () => ({ status: "completed" as const, finalText: "" }), close: async () => {} }),
		});
		const schemaRouter = new DriverQuotaRouter({
			drivers: [
				{ driver: mkSchemaDrv("no-schema", false), config: { id: "no-schema", kind: "codex-exec", maxConcurrent: 2 } },
				{ driver: mkSchemaDrv("yes-schema", true), config: { id: "yes-schema", kind: "codex-exec", maxConcurrent: 2 } },
			],
			roles: { default: ["no-schema", "yes-schema"] },
		});
		for (let i = 0; i < 10; i++) {
			const sel = await schemaRouter.acquireForRole("planner", { requireOutputSchema: true });
			expect(sel.driver.id).toBe("yes-schema");
			sel.release();
		}
		const fallbackRouter = new DriverQuotaRouter({
			drivers: [{ driver: mkSchemaDrv("only-no-schema", false), config: { id: "only-no-schema", kind: "codex-exec", maxConcurrent: 2 } }],
			roles: { default: ["only-no-schema"] },
		});
		const fb = await fallbackRouter.acquireForRole("planner", { requireOutputSchema: true });
		expect(fb.driver.id).toBe("only-no-schema");
		fb.release();
	});

	it("preserves accumulated token usage when a Codex app-server turn is interrupted (RSI-7)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-codex-abort-usage-"));
		try {
			const fakeCodex = makeFakeBinary(
				dir,
				"fake-codex-abort",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const msg = JSON.parse(line);
					if (msg.method === "initialize") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
					} else if (msg.method === "thread/start") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "th-abort", model: "gpt-6.2-sol" } } }));
					} else if (msg.method === "turn/start") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { turn: { id: "t-1" } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { inputTokens: 12000, cachedInputTokens: 4000, outputTokens: 850, reasoningOutputTokens: 200, totalTokens: 12850 } } } }));
						// Deliberately stall until interrupted by timeoutMs/signal!
					} else if (msg.method === "turn/interrupt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
					}
				});
				`,
			);
			const drv = new CodexAppServerDriver({ id: "codex-abort", kind: "codex-app-server", binary: fakeCodex });
			const sess = await drv.spawn({ runId: "r1", agentId: "a1", role: "worker", workspace: dir });
			const res = await sess.runTurn("long task", { timeoutMs: 250 });
			expect(res.status).toBe("interrupted");
			expect(res.usage?.totalTokens).toBe(12850);
			expect(res.usage?.inputTokens).toBe(12000);
			expect(res.usage?.outputTokens).toBe(850);
			expect(res.usage?.cachedTokens).toBe(4000);
			expect(res.usage?.cacheReadReported).toBe(true);
			expect(res.usage?.reasoningReported).toBe(true);
			await sess.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("wakes queued pool waiters on whichever eligible driver frees first, enforces strictCapabilities, and prefers in-process drivers for control-plane roles", async () => {
		const mk = (id: string, kind: "codex-exec" | "pi-in-process", supportsOutputSchema: boolean) => ({
			id,
			kind,
			capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema, supportsMcpHttp: false },
			healthCheck: async () => ({ ok: true as const, driverId: id, kind }),
			spawn: async () => ({ driverId: id, runTurn: async () => ({ status: "completed" as const, finalText: "" }), close: async () => {} }),
		});

		// 1. Unified pool condition-queue: 2 drivers with maxConcurrent=1; occupy both, enqueue waiter, release driver B -> waiter wakes on B immediately!
		const router = new DriverQuotaRouter({
			drivers: [
				{ driver: mk("drv-a", "codex-exec", true), config: { id: "drv-a", kind: "codex-exec", maxConcurrent: 1 } },
				{ driver: mk("drv-b", "codex-exec", true), config: { id: "drv-b", kind: "codex-exec", maxConcurrent: 1 } },
			],
			roles: { default: ["drv-a", "drv-b"] },
		});
		const s1 = await router.acquireForRole("worker");
		const s2 = await router.acquireForRole("worker");
		expect(new Set([s1.driver.id, s2.driver.id]).size).toBe(2);

		const pending3 = router.acquireForRole("worker");
		// Release s2 (whichever driver it is) -> pending3 MUST immediately get s2's freed driver without waiting on s1!
		const freedId = s2.driver.id;
		s2.release();
		const s3 = await pending3;
		expect(s3.driver.id).toBe(freedId);
		s1.release();
		s3.release();

		// 2. strictCapabilities throws when no driver supports outputSchema
		const noSchemaRouter = new DriverQuotaRouter({
			drivers: [{ driver: mk("plain", "codex-exec", false), config: { id: "plain", kind: "codex-exec", maxConcurrent: 1 } }],
			roles: { default: ["plain"] },
		});
		await expect(
			noSchemaRouter.acquireForRole("planner", { requireOutputSchema: true, strictCapabilities: true }),
		).rejects.toThrow(/supports required outputSchema/);

		// 3. preferInProcess routes planner/reviewer to pi-in-process when registered in role pool
		const mixedRouter = new DriverQuotaRouter({
			drivers: [
				{ driver: mk("cli-slow", "codex-exec", true), config: { id: "cli-slow", kind: "codex-exec", maxConcurrent: 2 } },
				{ driver: mk("api-fast", "pi-in-process", true), config: { id: "api-fast", kind: "pi-in-process", maxConcurrent: 2 } },
			],
			roles: { planner: ["cli-slow", "api-fast"] },
		});
		const planSel = await mixedRouter.acquireForRole("planner", { preferInProcess: true });
		expect(planSel.driver.id).toBe("api-fast");
		planSel.release();

		// 4. Shared strict JSON schema normalizer handles nested objects, arrays, and unions
		const normalized = normalizeStrictJsonSchema({
			type: "object",
			properties: {
				items: {
					type: "array",
					items: {
						anyOf: [
							{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } } },
							{ type: "string" },
						],
					},
				},
			},
		}) as any;
		expect(normalized.additionalProperties).toBe(false);
		expect(normalized.required).toEqual(["items"]);
		expect(normalized.properties.items.items.anyOf[0].additionalProperties).toBe(false);
		expect(normalized.properties.items.items.anyOf[0].required).toEqual(["a", "b"]);
	});

	it("reaps detached subprocess trees cleanly via killProcessTree", async () => {
		const { spawn } = await import("node:child_process");
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
			stdio: "ignore",
			detached: true,
		});
		expect(child.pid).toBeGreaterThan(0);
		await killProcessTree(child, 150);
		expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
	});

	it("detects agy-acp 0-token soft-text quota banners and converts them to rate_limited for automatic failover (RSI-17f)", async () => {
		const msg = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h24m9s.";
		const q = classifyQuotaError(msg);
		expect(q?.kind).toBe("window_exhausted");
		if (q?.kind === "window_exhausted") {
			expect(q.resetAtMs).toBeGreaterThan(Date.now() + 3 * 3_600_000);
			expect(q.resetAtMs).toBeLessThan(Date.now() + 4 * 3_600_000);
		}
		const dir = mkdtempSync(join(tmpdir(), "op-drv-agy-softquota-"));
		try {
			const fakeAgy = makeFakeBinary(
				dir,
				"fake-agy-quota",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }));
					else if (m.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "agy-q1" } }));
					else if (m.method === "session/set_model") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
					else if (m.method === "session/prompt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-q1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ${JSON.stringify(msg)} } } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }));
					}
				});
				`,
			);
			const drv = new AgyAcpDriver({ id: "claude", kind: "agy-acp", binary: fakeAgy, model: "claude-sonnet-5-5-medium" });
			const sess = await drv.spawn({ runId: "r-q", agentId: "a-q", role: "worker", workspace: dir });
			const res = await sess.runTurn("solve task");
			expect(res.status).toBe("rate_limited");
			expect(res.quotaError?.kind).toBe("window_exhausted");
			await sess.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves per-step streamed token telemetry on interrupted grok-acp and agy-acp turns", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-stream-usage-"));
		try {
			const fakeGrok = makeFakeBinary(
				dir,
				"fake-grok-stream-usage",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }));
					else if (m.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "g-u1", models: { currentModelId: "grok-4.7" } } }));
					else if (m.method === "session/prompt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: "g-u1", update: { sessionUpdate: "response_completed", usage: { input_tokens: 400, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 50, reasoning_tokens: 20 } } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/session_notification", params: { sessionId: "g-u1", update: { sessionUpdate: "response_completed", usage: { input_tokens: 100, cache_read_input_tokens: 2500, cache_creation_input_tokens: 0, output_tokens: 30, reasoning_tokens: 10 } } } }));
					} else if (m.method === "session/cancel") {
						process.exit(0);
					}
				});
				`,
			);
			const gDrv = new GrokAcpDriver({ id: "grok", kind: "grok-acp", binary: fakeGrok, model: "grok-4.7", cleanWorkerEnv: false });
			const gSess = await gDrv.spawn({ runId: "r-gu", agentId: "a-gu", role: "worker", workspace: dir });
			const gAbort = new AbortController();
			setTimeout(() => gAbort.abort(), 120);
			const gRes = await gSess.runTurn("long task", { signal: gAbort.signal });
			expect(gRes.status).toBe("interrupted");
			expect(gRes.usage?.inputTokens).toBe(5000);
			expect(gRes.usage?.cachedTokens).toBe(4500);
			expect(gRes.usage?.outputTokens).toBe(80);
			expect(gRes.usage?.reasoningTokens).toBe(30);
			expect(gRes.usage?.totalTokens).toBe(5080);
			expect(gRes.usage?.cacheReadReported).toBe(true);
			expect(gRes.usage?.reasoningReported).toBe(true);
			await gSess.close();

			const fakeAgy = makeFakeBinary(
				dir,
				"fake-agy-stream-usage",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }));
					else if (m.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "a-u1" } }));
					else if (m.method === "session/set_model") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
					else if (m.method === "session/prompt") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a-u1", update: { sessionUpdate: "usage_update", used: 0, size: 1048576 } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a-u1", update: { sessionUpdate: "usage_update", used: 18688, size: 1048576 } } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a-u1", update: { sessionUpdate: "usage_update", used: 19367, size: 1048576 } } }));
					} else if (m.method === "session/cancel") {
						process.exit(0);
					}
				});
				`,
			);
			const aDrv = new AgyAcpDriver({ id: "gemini", kind: "agy-acp", binary: fakeAgy, model: "gemini-4-neon-low" });
			const aSess = await aDrv.spawn({ runId: "r-au", agentId: "a-au", role: "worker", workspace: dir });
			const aAbort = new AbortController();
			setTimeout(() => aAbort.abort(), 120);
			const aRes = await aSess.runTurn("long task", { signal: aAbort.signal });
			expect(aRes.status).toBe("interrupted");
			expect(aRes.usage?.totalTokens).toBe(38055);
			await aSess.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles codex app-server unexpected exit without unhandled EPIPE and waits out temporary DriverQuotaRouter cooldown", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-codex-epipe-"));
		try {
			const fakeCodex = makeFakeBinary(
				dir,
				"fake-codex-epipe",
				`
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
					else if (m.method === "thread/start") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { thread: { id: "th-1", model: "gpt-5.4" } } }));
					else if (m.method === "turn/start") {
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { turn: { id: "tu-1" } } }));
						setTimeout(() => process.exit(1), 25);
					}
				});
				`,
			);
			const drv = new CodexAppServerDriver({ id: "codex", kind: "codex-app-server", binary: fakeCodex, cleanWorkerEnv: false });
			const sess = await drv.spawn({ runId: "r-ce", agentId: "a-ce", role: "worker", workspace: dir });
			const res = await sess.runTurn("crash cleanly");
			expect(res.status).toBe("failed");
			// Writing after exit must not throw EPIPE
			await expect(sess.interrupt?.()).resolves.toBeUndefined();
			await sess.close();

			// DriverQuotaRouter waits out temporary cooldown instead of immediately throwing
			const mockDrv: WorkerDriver = {
				id: "solo-cd",
				kind: "codex-exec",
				capabilities: { supportsSteer: false, supportsResume: false, supportsOutputSchema: false, supportsMcpHttp: false },
				async healthCheck() { return { ok: true, driverId: "solo-cd", kind: "codex-exec" }; },
				async spawn() {
					return { driverId: "solo-cd", async runTurn() { return { status: "completed", finalText: "ok" }; }, async close() {} };
				},
			};
			const router = new DriverQuotaRouter({
				drivers: [{ driver: mockDrv, config: { id: "solo-cd", kind: "codex-exec", maxConcurrent: 1 } }],
				roles: { default: ["solo-cd"] },
			});
			router.reportQuotaError("solo-cd", { kind: "window_exhausted", resetAtMs: Date.now() + 120, raw: "temp cooldown" });
			const t0 = Date.now();
			const sel = await router.acquireForRole("worker");
			expect(sel.driver.id).toBe("solo-cd");
			expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
			sel.release();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("injects loopback NO_PROXY in buildCliEnv, isolates per-session GROK_HOME, and fails fast when Grok ACP MCP handshake fails", async () => {
		const env = buildCliEnv(["SECRET_KEY"], { NO_PROXY: "internal.corp", SECRET_KEY: "removed" });
		expect(env.SECRET_KEY).toBeUndefined();
		expect(env.NO_PROXY).toContain("internal.corp");
		expect(env.NO_PROXY).toContain("127.0.0.1");
		expect(env.NO_PROXY).toContain("localhost");
		expect(env.NO_PROXY).toContain("::1");
		expect(env.no_proxy).toBe(env.NO_PROXY);

		const dir = mkdtempSync(join(tmpdir(), "op-drv-grok-mcp-"));
		const prevGrokHome = process.env.GROK_HOME;
		delete process.env.GROK_HOME;
		try {
			// 1. Failing MCP server_status must reject spawn() immediately and clean up temp GROK_HOME
			const capturedHomeFile = join(dir, "captured-home.txt");
			const fakeFail = makeFakeBinary(
				dir,
				"fake-grok-mcp-fail",
				`
				const fs = require("node:fs");
				fs.writeFileSync(${JSON.stringify(capturedHomeFile)}, process.env.GROK_HOME || "");
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
					else if (m.method === "session/new") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/mcp/init_progress", params: { total: 1, connected: 0 } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-fail" } }));
						setTimeout(() => {
							console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/mcp/server_status", params: { name: "swarm", status: "unavailable", detail: "HTTP 400 Direct IP" } }));
						}, 20);
					}
				});
				`,
			);
			const failDrv = new GrokAcpDriver({ id: "grok", kind: "grok-acp", binary: fakeFail });
			const errors: string[] = [];
			await expect(
				failDrv.spawn({
					runId: "r-mf",
					agentId: "a-mf",
					role: "worker",
					workspace: dir,
					mcp: { serverName: "swarm", url: "http://127.0.0.1:9/mcp", token: "t", toolNames: ["report_finding"], stdioBridgePath: "" },
					onActivity: (ev) => {
						if (ev.type === "error") errors.push(ev.message);
					},
				}),
			).rejects.toThrow(/MCP server "swarm" unavailable/);
			expect(errors.length).toBe(1);
			const failHome = readFileSync(capturedHomeFile, "utf8").trim();
			expect(failHome).toContain("onepiece-grok-home-");
			expect(existsSync(failHome)).toBe(false);

			// 2. Ready MCP server_status succeeds, passes loopback NO_PROXY, and cleans up isolated GROK_HOME on close()
			const capturedOkFile = join(dir, "captured-ok.json");
			const fakeOk = makeFakeBinary(
				dir,
				"fake-grok-mcp-ok",
				`
				const fs = require("node:fs");
				fs.writeFileSync(${JSON.stringify(capturedOkFile)}, JSON.stringify({ grokHome: process.env.GROK_HOME, noProxy: process.env.NO_PROXY }));
				const rl = require("node:readline").createInterface({ input: process.stdin });
				rl.on("line", (line) => {
					const m = JSON.parse(line);
					if (m.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }));
					else if (m.method === "session/new") {
						console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/mcp/init_progress", params: { total: 1, connected: 0 } }));
						console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s-ok" } }));
						setTimeout(() => {
							console.log(JSON.stringify({ jsonrpc: "2.0", method: "_x.ai/mcp/server_status", params: { name: "swarm", status: "ready" } }));
						}, 20);
					}
				});
				`,
			);
			const okDrv = new GrokAcpDriver({ id: "grok", kind: "grok-acp", binary: fakeOk });
			const sess = await okDrv.spawn({
				runId: "r-ok",
				agentId: "a-ok",
				role: "worker",
				workspace: dir,
				mcp: { serverName: "swarm", url: "http://127.0.0.1:9/mcp", token: "t", toolNames: ["report_finding"], stdioBridgePath: "" },
			});
			const okMeta = JSON.parse(readFileSync(capturedOkFile, "utf8"));
			expect(okMeta.grokHome).toContain("onepiece-grok-home-");
			expect(okMeta.grokHome).not.toBe(failHome);
			expect(okMeta.noProxy).toContain("127.0.0.1");
			expect(existsSync(okMeta.grokHome)).toBe(true);
			await sess.close();
			expect(existsSync(okMeta.grokHome)).toBe(false);
		} finally {
			if (prevGrokHome !== undefined) process.env.GROK_HOME = prevGrokHome;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("preserves deduplicated per-message assistant token usage when ClaudeCliDriver is aborted before type=result", async () => {
		const dir = mkdtempSync(join(tmpdir(), "op-drv-claude-abort-"));
		try {
			// Fake claude-cli that streams two frames for msg_1 (deduplicated via max), one frame for msg_2, then hangs until cancelled.
			const fakeClaudeAbort = makeFakeBinary(
				dir,
				"fake-claude-abort",
				`
				console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cl-s1", model: "claude-sonnet-5-5" }));
				console.log(JSON.stringify({
					type: "assistant",
					session_id: "cl-s1",
					message: {
						id: "msg_1",
						model: "claude-sonnet-5-5",
						content: [{ type: "thinking", thinking: "plan" }],
						usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 10, output_tokens_details: { thinking_tokens: 10 } }
					}
				}));
				console.log(JSON.stringify({
					type: "assistant",
					session_id: "cl-s1",
					message: {
						id: "msg_1",
						model: "claude-sonnet-5-5",
						content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "echo hi" } }],
						usage: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, output_tokens: 45, output_tokens_details: { thinking_tokens: 10 } }
					}
				}));
				console.log(JSON.stringify({
					type: "assistant",
					session_id: "cl-s1",
					message: {
						id: "msg_2",
						model: "claude-sonnet-5-5",
						content: [{ type: "text", text: "still working..." }],
						usage: { input_tokens: 50, cache_read_input_tokens: 2600, cache_creation_input_tokens: 0, output_tokens: 30 }
					}
				}));
				setTimeout(() => {}, 60000);
				`,
			);
			const drv = new ClaudeCliDriver({ id: "claude-sonnet", kind: "claude-cli", binary: fakeClaudeAbort, model: "sonnet" });
			const sess = await drv.spawn({ runId: "r-cl", agentId: "a-cl", role: "worker", workspace: dir });
			const ac = new AbortController();
			setTimeout(() => ac.abort(new Error("straggler cancel")), 180);
			const res = await sess.runTurn("optimize kernel", { signal: ac.signal });
			expect(res.status).toBe("interrupted");
			expect(res.sessionId).toBe("cl-s1");
			// msg_1: 100 + 2000 + 500 = 2600 input, 45 output (max of 10 & 45); msg_2: 50 + 2600 = 2650 input, 30 output
			expect(res.usage?.inputTokens).toBe(5250);
			expect(res.usage?.cachedTokens).toBe(4600);
			expect(res.usage?.cacheWriteTokens).toBe(500);
			expect(res.usage?.outputTokens).toBe(75);
			expect(res.usage?.reasoningTokens).toBe(10);
			expect(res.usage?.totalTokens).toBe(5325);
			expect(res.usage?.cacheReadReported).toBe(true);
			expect(res.usage?.cacheWriteReported).toBe(true);
			await sess.close();

			// Completed turn sums all models in result.modelUsage and prefers authoritative result usage over stream frames
			const fakeClaudeDone = makeFakeBinary(
				dir,
				"fake-claude-done",
				`
				console.log(JSON.stringify({
					type: "assistant",
					session_id: "cl-s2",
					message: { id: "msg_a", model: "claude-opus-5-5", content: [{ type: "text", text: "done" }], usage: { input_tokens: 1, output_tokens: 1 } }
				}));
				console.log(JSON.stringify({
					type: "result",
					session_id: "cl-s2",
					result: "done",
					duration_ms: 420,
					total_cost_usd: 0.15,
					modelUsage: {
						"claude-opus-5-5": { inputTokens: 20, cacheReadInputTokens: 1000, cacheCreationInputTokens: 200, outputTokens: 80, thinkingTokens: 30 },
						"claude-haiku-4-5": { inputTokens: 10, cacheReadInputTokens: 100, cacheCreationInputTokens: 0, outputTokens: 15, thinkingTokens: 0 }
					}
				}));
				`,
			);
			const drvDone = new ClaudeCliDriver({ id: "claude-opus", kind: "claude-cli", binary: fakeClaudeDone, model: "opus" });
			const sessDone = await drvDone.spawn({ runId: "r-cl2", agentId: "a-cl2", role: "worker", workspace: dir });
			const doneRes = await sessDone.runTurn("finish");
			expect(doneRes.status).toBe("completed");
			expect(doneRes.usage?.inputTokens).toBe(1330);
			expect(doneRes.usage?.cachedTokens).toBe(1100);
			expect(doneRes.usage?.cacheWriteTokens).toBe(200);
			expect(doneRes.usage?.outputTokens).toBe(95);
			expect(doneRes.usage?.reasoningTokens).toBe(30);
			expect(doneRes.usage?.totalTokens).toBe(1425);
			expect(doneRes.usage?.usd).toBe(0.15);
			await sessDone.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
