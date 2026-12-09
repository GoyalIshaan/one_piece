import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
	DriverCapabilities,
	DriverKind,
	WorkerDriver,
	WorkerSession,
	WorkerSpawnSpec,
	WorkerTurnResult,
} from "@one-piece/core";
import { DriverQuotaRouter } from "@one-piece/drivers";
import { SqliteStore } from "@one-piece/store";
import { SwarmOS } from "../src/index.ts";

const HOOK_SCRIPT = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../../drivers/src/claude-ledger-hook.mjs",
);

class ControlledDriver implements WorkerDriver {
	readonly id: string;
	readonly kind: DriverKind;
	readonly capabilities: DriverCapabilities;
	readonly spawnedSpecs: WorkerSpawnSpec[] = [];
	readonly steers: string[] = [];
	readonly prompts: string[] = [];
	interruptCount = 0;
	private readonly onTurn: (ctx: {
		spec: WorkerSpawnSpec;
		prompt: string;
		turn: number;
		waitForInterrupt: () => Promise<void>;
	}) => Promise<WorkerTurnResult>;

	constructor(opts: {
		id: string;
		kind: DriverKind;
		supportsSteer: boolean;
		supportsResume?: boolean;
		onTurn: ControlledDriver["onTurn"];
	}) {
		this.id = opts.id;
		this.kind = opts.kind;
		this.capabilities = {
			supportsSteer: opts.supportsSteer,
			supportsResume: opts.supportsResume ?? true,
			supportsOutputSchema: true,
			supportsMcpHttp: true,
		};
		this.onTurn = opts.onTurn;
	}

	async healthCheck() {
		return { ok: true as const, driverId: this.id, kind: this.kind, version: "test-1.0" };
	}

	async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
		this.spawnedSpecs.push(spec);
		let turn = 0;
		let resolveInterrupt: (() => void) | undefined;
		let interrupted = false;
		const self = this;
		const sid = `${this.id}-sess-${this.spawnedSpecs.length}`;
		return {
			driverId: this.id,
			sessionId: sid,
			async runTurn(prompt) {
				turn += 1;
				self.prompts.push(prompt);
				interrupted = false;
				const waitForInterrupt = () =>
					interrupted
						? Promise.resolve()
						: new Promise<void>((r) => {
							resolveInterrupt = r;
						});
				return self.onTurn({ spec, prompt, turn, waitForInterrupt });
			},
			async steer(msg) {
				self.steers.push(msg);
			},
			async interrupt() {
				self.interruptCount += 1;
				interrupted = true;
				resolveInterrupt?.();
				resolveInterrupt = undefined;
			},
			async close() {},
		};
	}
}

function makeSeedWorkspace(prefix: string): { dir: string; seed: string; runDir: string } {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const seed = join(dir, "seed");
	const runDir = join(dir, "run");
	mkdirSync(seed, { recursive: true });
	writeFileSync(join(seed, "app.txt"), "v0\n", "utf8");
	return { dir, seed, runDir };
}

describe("Arm B Push-Ledger: strict isolation & 4-path driver-native delivery", () => {
	it("stays 100% inert when boardPushMode is 'off' (zero hook files, zero ledger events)", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-off-");
		try {
			const store = new SqliteStore(":memory:");
			const claudeSpy = new ControlledDriver({
				id: "claude-spy",
				kind: "claude-cli",
				supportsSteer: false,
				onTurn: async ({ spec }) => {
					spec.onActivity?.({ type: "tool_call", name: "bash", callId: "c1" });
					spec.onActivity?.({ type: "tool_result", name: "bash", callId: "c1" });
					return { status: "completed", finalText: "done", usage: { inputTokens: 100, outputTokens: 10, durationMs: 5 } };
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: claudeSpy, config: { id: "claude-spy", kind: "claude-cli", maxConcurrent: 2 } }],
				roles: { default: ["claude-spy"] },
			});
			const os = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "Off test", text: "Verify off mode" },
				store,
				router,
			});
			try {
				const h = await os.spawnWorker({ role: "worker", handle: "w1", toolScope: { board: "read-write" } });
				await h.runTurn("do work");
				await h.close();
				expect(claudeSpy.spawnedSpecs[0]!.ledgerHookFile).toBeUndefined();
				expect(existsSync(join(runDir, "ledger-hooks"))).toBe(false);
				const ledgerEvs = store.events(os.runId).filter((e) => e.type === "board.ledger_pushed");
				expect(ledgerEvs).toHaveLength(0);
			} finally {
				await os.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 1 (mcp_piggyback): marks board_search hits seen before collectDelta (zero self-echo) and appends unread updates", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-mcp-");
		try {
			const store = new SqliteStore(":memory:");
			let osRef!: SwarmOS;
			let searchOutputText = "";
			let postOutputText = "";
			let peerPostId = "";
			let peer2PostId = "";
			const spy = new ControlledDriver({
				id: "mcp-spy",
				kind: "codex-exec",
				supportsSteer: false,
				onTurn: async ({ spec }) => {
					const boardSearch = spec.tools!.find((t) => t.name === "board_search")!;
					const boardPost = spec.tools!.find((t) => t.name === "board_post")!;
					const ctx = { runId: spec.runId, agentId: spec.agentId, role: spec.role, signal: new AbortController().signal };

					// Publish peerPostId AFTER outer turn start (so it's unread!), then call board_search.
					// board_search returns peerPostId in its body and MUST NOT echo peerPostId in a ledger footer!
					peerPostId = osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_peer",
						authorHandle: "peer-1",
						channel: "swarm",
						visibility: "global",
						kind: "blocker",
						topic: "endian",
						body: "Must be big-endian",
					}).id;
					const res1 = await boardSearch.execute({ query: "" }, ctx);
					searchOutputText = res1.text;

					// Now a second peer post arrives; calling board_post should piggyback ONLY peer2PostId!
					peer2PostId = osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_peer",
						authorHandle: "peer-1",
						channel: "swarm",
						visibility: "global",
						kind: "discovery",
						topic: "cache",
						body: "New discovery after search",
					}).id;
					const res2 = await boardPost.execute({ text: "My update", topic: "work" }, ctx);
					postOutputText = res2.text;
					return { status: "completed", finalText: "ok" };
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: spy, config: { id: "mcp-spy", kind: "codex-exec", maxConcurrent: 2 } }],
				roles: { default: ["mcp-spy"] },
			});
			osRef = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "MCP piggyback", text: "Test zero self-echo" },
				boardPushMode: "push-ledger",
				boardPushPolicy: { allowCheckpointResume: false },
				store,
				router,
			});
			try {
				const h = await osRef.spawnWorker({ role: "worker", handle: "w-mcp", toolScope: { board: "read-write" } });
				await h.runTurn("start");
				await h.close();

				expect(searchOutputText).toContain(peerPostId);
				expect(searchOutputText).not.toContain("[Swarm Ledger Update");
				expect(postOutputText).toContain("[Swarm Ledger Update");
				expect(postOutputText).toContain(peer2PostId);
				expect(postOutputText).not.toContain(peerPostId);
			} finally {
				await osRef.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 2a (native_steer): fires on tool_streak and urgent @mention with ZERO double-steer", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-steer-");
		try {
			const store = new SqliteStore(":memory:");
			let osRef!: SwarmOS;
			const codexSpy = new ControlledDriver({
				id: "codex-spy",
				kind: "codex-app-server",
				supportsSteer: true,
				onTurn: async ({ spec }) => {
					// 1. Publish a global discovery and run 3 local tool calls (threshold=3) -> 1 native steer
					osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_other",
						authorHandle: "other",
						channel: "swarm",
						visibility: "global",
						kind: "discovery",
						topic: "api",
						body: "Use v2 endpoint",
					});
					for (let i = 1; i <= 3; i++) {
						spec.onActivity?.({ type: "tool_call", name: "bash", callId: `b${i}`, isMcp: false });
						spec.onActivity?.({ type: "tool_result", name: "bash", callId: `b${i}`, isMcp: false });
					}
					// 2. Publish an explicit @mention -> must fire EXACTLY ONCE (no double-steer from unsubBoardInbox!)
					osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_other",
						authorHandle: "other",
						channel: "swarm",
						visibility: "global",
						kind: "blocker",
						topic: "urgent",
						body: "@w-codex stop and check schema",
					});
					return { status: "completed", finalText: "done", usage: { inputTokens: 1000, cachedTokens: 900, outputTokens: 20 } };
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: codexSpy, config: { id: "codex-spy", kind: "codex-app-server", maxConcurrent: 2 } }],
				roles: { default: ["codex-spy"] },
			});
			osRef = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "Steer test", text: "Test native steer + zero double-steer" },
				boardPushMode: "push-ledger",
				boardPushPolicy: { localToolStreakThreshold: 3, minGapMs: 60_000, intervalMs: 120_000 },
				store,
				router,
			});
			try {
				const h = await osRef.spawnWorker({ role: "worker", handle: "w-codex", toolScope: { board: "read-write" } });
				await h.runTurn("work");
				await h.close();

				expect(codexSpy.steers).toHaveLength(2);
				expect(codexSpy.steers[0]).toContain("Use v2 endpoint");
				expect(codexSpy.steers[1]).toContain("@w-codex stop and check schema");

				const pushedEvents = store.events(osRef.runId).filter((e) => e.type === "board.ledger_pushed");
				expect(pushedEvents).toHaveLength(2);
				expect(pushedEvents[0]!.nodeId).toBe(h.agent.id);
				expect(pushedEvents[0]!.data.via).toBe("native_steer");
				expect(pushedEvents[0]!.data.trigger).toBe("tool_streak");
				expect(pushedEvents[1]!.data.trigger).toBe("mention_urgent");
			} finally {
				await osRef.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 2b (claude_hook): sh-guarded PostToolUse drop-file injects additionalContext, writes .ack, and commits cursor cleanly", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-claude-");
		try {
			const store = new SqliteStore(":memory:");
			let osRef!: SwarmOS;
			let hookStdoutWhenEmpty = "";
			let hookStdoutWhenArmed = "";
			const claudeSpy = new ControlledDriver({
				id: "claude-spy",
				kind: "claude-cli",
				supportsSteer: false,
				onTurn: async ({ spec }) => {
					const hookFile = spec.ledgerHookFile!;
					expect(hookFile).toBeTruthy();

					// Empty drop-file: sh guard exits 0 with empty stdout
					hookStdoutWhenEmpty = execFileSync(
						"sh",
						["-c", `[ -f "$ONE_PIECE_LEDGER_HOOK_FILE" ] || exit 0; exec "${process.execPath}" "${HOOK_SCRIPT}"`],
						{ env: { ...process.env, ONE_PIECE_LEDGER_HOOK_FILE: hookFile }, encoding: "utf8" },
					);

					// Publish unread post & hit tool streak=2 -> arms drop-file!
					osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_other",
						authorHandle: "other",
						channel: "swarm",
						visibility: "global",
						kind: "discovery",
						topic: "hook",
						body: "Hook delivery payload",
					});
					spec.onActivity?.({ type: "tool_call", name: "Bash", callId: "t1", isMcp: false });
					spec.onActivity?.({ type: "tool_result", name: "Bash", callId: "t1", isMcp: false });
					spec.onActivity?.({ type: "tool_call", name: "Read", callId: "t2", isMcp: false });
					spec.onActivity?.({ type: "tool_result", name: "Read", callId: "t2", isMcp: false });

					// Drop-file must now exist on disk!
					expect(existsSync(hookFile)).toBe(true);

					// Simulate Claude invoking the sh-guarded PostToolUse hook on tool #3
					spec.onActivity?.({ type: "tool_call", name: "Edit", callId: "t3", isMcp: false });
					hookStdoutWhenArmed = execFileSync(
						"sh",
						["-c", `[ -f "$ONE_PIECE_LEDGER_HOOK_FILE" ] || exit 0; exec "${process.execPath}" "${HOOK_SCRIPT}"`],
						{ env: { ...process.env, ONE_PIECE_LEDGER_HOOK_FILE: hookFile }, encoding: "utf8" },
					);
					spec.onActivity?.({ type: "tool_result", name: "Edit", callId: "t3", isMcp: false });

					// After tool_result reconciles .ack, both drop-file and .ack are cleaned up!
					expect(existsSync(hookFile)).toBe(false);
					expect(existsSync(`${hookFile}.ack`)).toBe(false);
					return { status: "completed", finalText: "done" };
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: claudeSpy, config: { id: "claude-spy", kind: "claude-cli", maxConcurrent: 2 } }],
				roles: { default: ["claude-spy"] },
			});
			osRef = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "Claude hook test", text: "Test sh-guarded PostToolUse hook" },
				boardPushMode: "push-ledger",
				boardPushPolicy: { localToolStreakThreshold: 2, minGapMs: 0 },
				store,
				router,
			});
			try {
				const h = await osRef.spawnWorker({ role: "worker", handle: "w-claude", toolScope: { board: "read-write" } });
				await h.runTurn("work");
				await h.close();

				expect(hookStdoutWhenEmpty).toBe("");
				const parsed = JSON.parse(hookStdoutWhenArmed);
				expect(parsed.hookSpecificOutput.hookEventName).toBe("PostToolUse");
				expect(parsed.hookSpecificOutput.additionalContext).toContain("Hook delivery payload");

				const pushed = store.events(osRef.runId).filter((e) => e.type === "board.ledger_pushed");
				expect(pushed).toHaveLength(1);
				expect(pushed[0]!.data.via).toBe("claude_hook");
			} finally {
				await osRef.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 2c (checkpoint_resume): waits for inFlightToolCount===0, handles cancelled tool, skips TriggerEngine false stalls, and emits ledger_pushed AFTER yielded agent.turn", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-acp-");
		try {
			const store = new SqliteStore(":memory:");
			let osRef!: SwarmOS;
			const acpSpy = new ControlledDriver({
				id: "agy-spy",
				kind: "agy-acp",
				supportsSteer: false,
				supportsResume: true,
				onTurn: async ({ spec, turn, waitForInterrupt }) => {
					if (turn <= 4) {
						// Start a tool call (inFlightToolCount = 1), publish an urgent @mention while in flight:
						// interrupt MUST NOT fire while tool is in flight!
						spec.onActivity?.({ type: "tool_call", name: "bash", callId: `c-${turn}`, isMcp: false });
						osRef.board.publish({
							runId: osRef.runId,
							authorAgentId: "agt_other",
							authorHandle: "other",
							channel: "swarm",
							visibility: "global",
							kind: "blocker",
							topic: `step-${turn}`,
							body: `@w-agy checkpoint update ${turn}`,
						});
						expect(acpSpy.interruptCount).toBe(turn - 1);
						// Complete (or cancel on turn 2!) the in-flight tool -> inFlightToolCount hits 0 -> interrupt fires!
						spec.onActivity?.({
							type: "tool_result",
							name: "bash",
							callId: `c-${turn}`,
							isError: turn === 2,
							isMcp: false,
						});
						await waitForInterrupt();
						return {
							status: "yielded",
							finalText: "",
							sessionId: "agy-sess-1",
							usage: { inputTokens: 10_000, cachedTokens: 9_500, outputTokens: 50, durationMs: 20 },
						};
					}
					// Turn 5: completed cleanly!
					return {
						status: "completed",
						finalText: "all done after 4 checkpoint resumes",
						sessionId: "agy-sess-1",
						usage: { inputTokens: 50_000, cachedTokens: 48_000, outputTokens: 100, durationMs: 30 },
					};
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: acpSpy, config: { id: "agy-spy", kind: "agy-acp", maxConcurrent: 2 } }],
				roles: { default: ["agy-spy"] },
			});
			osRef = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "ACP checkpoint test", text: "Test safe checkpoint_resume" },
				boardPushMode: "push-ledger",
				boardPushPolicy: { minGapMs: 0, maxPushesPerTurn: 4 },
				maxRepeatedTurns: 3, // Even after 4 yielded turns with identical diffSha, TriggerEngine MUST NOT false-stall!
				store,
				router,
			});
			try {
				const h = await osRef.spawnWorker({
					role: "worker",
					handle: "w-agy",
					readOnly: true,
					toolScope: { board: "read-write" },
				});
				const res = await h.runTurn("initial task");
				await h.close();

				expect(res.status).toBe("completed");
				expect(res.finalText).toContain("all done after 4 checkpoint resumes");
				expect(acpSpy.prompts).toHaveLength(5);
				expect(acpSpy.prompts[1]).toContain("checkpoint update 1");
				expect(acpSpy.prompts[1]).toContain("Continue your task from where you left off.");

				const allEvents = store.events(osRef.runId);
				// ZERO false TriggerEngine stall detections despite 4 yielded turns > maxRepeatedTurns(3)!
				expect(allEvents.filter((e) => e.type === "agent.stalled")).toHaveLength(0);

				// Every `board.ledger_pushed(checkpoint_resume)` MUST be emitted strictly AFTER its `agent.turn(ledgerYield: true)`!
				const relevant = allEvents.filter(
					(e) => (e.type === "agent.turn" && e.data.ledgerYield === true) || e.type === "board.ledger_pushed",
				);
				expect(relevant).toHaveLength(8);
				for (let i = 0; i < 4; i++) {
					expect(relevant[i * 2]!.type).toBe("agent.turn");
					expect(relevant[i * 2]!.data.ledgerYield).toBe(true);
					expect(relevant[i * 2 + 1]!.type).toBe("board.ledger_pushed");
					expect(relevant[i * 2 + 1]!.data.via).toBe("checkpoint_resume");
					expect(relevant[i * 2 + 1]!.seq).toBeGreaterThan(relevant[i * 2]!.seq);
				}
			} finally {
				await osRef.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 2b + Path 1 race: MCP tool call disarms pending Claude hook drop-file to prevent double delivery", async () => {
		const { dir, seed, runDir } = makeSeedWorkspace("op-pl-claude-mcp-race-");
		try {
			const store = new SqliteStore(":memory:");
			let osRef!: SwarmOS;
			let postOutputText = "";
			let hookStdoutAfterMcp = "";
			const claudeSpy = new ControlledDriver({
				id: "claude-spy",
				kind: "claude-cli",
				supportsSteer: false,
				onTurn: async ({ spec }) => {
					const hookFile = spec.ledgerHookFile!;
					const boardPost = spec.tools!.find((t) => t.name === "board_post")!;
					const ctx = { runId: spec.runId, agentId: spec.agentId, role: spec.role, signal: new AbortController().signal };

					// Publish unread post & hit tool streak=2 -> arms drop-file on disk!
					osRef.board.publish({
						runId: osRef.runId,
						authorAgentId: "agt_other",
						authorHandle: "other",
						channel: "swarm",
						visibility: "global",
						kind: "discovery",
						topic: "race",
						body: "Deliver me exactly once",
					});
					spec.onActivity?.({ type: "tool_call", name: "Bash", callId: "t1", isMcp: false });
					spec.onActivity?.({ type: "tool_result", name: "Bash", callId: "t1", isMcp: false });
					spec.onActivity?.({ type: "tool_call", name: "Read", callId: "t2", isMcp: false });
					spec.onActivity?.({ type: "tool_result", name: "Read", callId: "t2", isMcp: false });
					expect(existsSync(hookFile)).toBe(true);

					// Next tool call is an MCP tool (board_post): MCP piggyback delivers the unread post
					// AND MUST disarm the pending drop-file before PostToolUse fires!
					spec.onActivity?.({ type: "tool_call", name: "mcp__swarm__board_post", callId: "t3", isMcp: true });
					const res = await boardPost.execute({ text: "Posting progress", topic: "work" }, ctx);
					postOutputText = res.text;
					expect(existsSync(hookFile)).toBe(false);

					// Claude now invokes PostToolUse on the MCP tool -> must be a silent no-op!
					hookStdoutAfterMcp = execFileSync(
						"sh",
						["-c", `[ -f "$ONE_PIECE_LEDGER_HOOK_FILE" ] || exit 0; exec "${process.execPath}" "${HOOK_SCRIPT}"`],
						{ env: { ...process.env, ONE_PIECE_LEDGER_HOOK_FILE: hookFile }, encoding: "utf8" },
					);
					spec.onActivity?.({ type: "tool_result", name: "mcp__swarm__board_post", callId: "t3", isMcp: true });
					return { status: "completed", finalText: "done" };
				},
			});
			const router = new DriverQuotaRouter({
				drivers: [{ driver: claudeSpy, config: { id: "claude-spy", kind: "claude-cli", maxConcurrent: 2 } }],
				roles: { default: ["claude-spy"] },
			});
			osRef = await SwarmOS.create({
				runDir,
				workspace: seed,
				topology: "single",
				goal: { title: "Claude MCP race", text: "Ensure zero double delivery" },
				boardPushMode: "push-ledger",
				boardPushPolicy: { localToolStreakThreshold: 2, minGapMs: 0 },
				store,
				router,
			});
			try {
				const h = await osRef.spawnWorker({ role: "worker", handle: "w-claude-race", toolScope: { board: "read-write" } });
				await h.runTurn("work");
				await h.close();

				expect(postOutputText).toContain("Deliver me exactly once");
				expect(hookStdoutAfterMcp).toBe("");
				const pushed = store.events(osRef.runId).filter((e) => e.type === "board.ledger_pushed");
				expect(pushed).toHaveLength(1);
				expect(pushed[0]!.data.via).toBe("mcp_piggyback");
			} finally {
				await osRef.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("Path 2c guard: never calls interrupt() on subprocess CLI drivers (codex-exec, gemini-cli, grok-cli)", async () => {
		for (const kind of ["codex-exec", "gemini-cli", "grok-cli"] as const) {
			const { dir, seed, runDir } = makeSeedWorkspace(`op-pl-guard-${kind}-`);
			try {
				const store = new SqliteStore(":memory:");
				let osRef!: SwarmOS;
				const cliSpy = new ControlledDriver({
					id: `${kind}-spy`,
					kind,
					supportsSteer: false,
					supportsResume: true,
					onTurn: async ({ spec }) => {
						osRef.board.publish({
							runId: osRef.runId,
							authorAgentId: "agt_other",
							authorHandle: "other",
							channel: "swarm",
							visibility: "global",
							kind: "blocker",
							topic: "urgent",
							body: "@w-cli urgent mention that must not kill subprocess CLI",
						});
						spec.onActivity?.({ type: "tool_call", name: "bash", callId: "c1", isMcp: false });
						spec.onActivity?.({ type: "tool_result", name: "bash", callId: "c1", isMcp: false });
						return { status: "completed", finalText: "completed safely" };
					},
				});
				const router = new DriverQuotaRouter({
					drivers: [{ driver: cliSpy, config: { id: `${kind}-spy`, kind, maxConcurrent: 2 } }],
					roles: { default: [`${kind}-spy`] },
				});
				osRef = await SwarmOS.create({
					runDir,
					workspace: seed,
					topology: "single",
					goal: { title: `Guard ${kind}`, text: "Never kill CLI driver via Path 2c" },
					boardPushMode: "push-ledger",
					boardPushPolicy: { localToolStreakThreshold: 1, minGapMs: 0, allowCheckpointResume: true },
					store,
					router,
				});
				try {
					const h = await osRef.spawnWorker({ role: "worker", handle: "w-cli", toolScope: { board: "read-write" } });
					const res = await h.runTurn("work");
					await h.close();
					expect(res.status).toBe("completed");
					expect(cliSpy.interruptCount).toBe(0);
				} finally {
					await osRef.dispose();
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
	});
});
