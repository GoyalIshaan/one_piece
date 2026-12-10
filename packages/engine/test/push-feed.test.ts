import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type AgentRecord,
	type DecisionModelClient,
	type DecisionRequest,
	type DecisionResponse,
	EventBus,
	MemoryStore,
	Redactor,
	type WorkerDriver,
	type WorkerHandle,
	type WorkerSession,
	type WorkerSpawnSpec,
	type WorkerTurnResult,
} from "@one-piece/core";
import { DriverQuotaRouter } from "@one-piece/drivers";
import { SwarmBoardService } from "@one-piece/module-reddit";
import { SqliteStore } from "@one-piece/store";
import { SwarmOS } from "../src/os.ts";
import { extractPathsFromArgsPreview, PushFeedController } from "../src/push-feed.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length) {
		const d = tempDirs.pop()!;
		rmSync(d, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const d = mkdtempSync(join(tmpdir(), "one-piece-push-feed-"));
	tempDirs.push(d);
	return d;
}

function putAgent(
	store: MemoryStore,
	runId: string,
	agent: { id: string; handle: string; role: AgentRecord["role"]; subtreeId?: string; boardChannel?: string },
): void {
	const now = Date.now();
	store.put("agents", {
		id: agent.id,
		runId,
		handle: agent.handle,
		role: agent.role,
		driverId: "test",
		workspace: "/tmp/ws",
		subtreeId: agent.subtreeId,
		boardChannel: agent.boardChannel,
		status: "running",
		turns: 0,
		spent: {},
		createdAt: now,
		updatedAt: now,
	});
}

function mockHandle(
	agentId: string,
	opts: { steer?: (msg: string) => Promise<void>; interrupt?: () => Promise<void>; sessionId?: string } = {},
): WorkerHandle {
	return {
		agent: { id: agentId } as AgentRecord,
		session: {
			sessionId: opts.sessionId ?? `sess-${agentId}`,
			driverId: "test",
		} as WorkerHandle["session"],
		runTurn: async () => ({ status: "completed", finalText: "", usage: {} }),
		steer: opts.steer,
		interrupt: opts.interrupt,
		close: async () => {},
	} as unknown as WorkerHandle;
}

function makeMockJev(
	handler: (req: DecisionRequest) => Record<string, number>,
): { client: DecisionModelClient; requests: DecisionRequest[] } {
	const requests: DecisionRequest[] = [];
	const client: DecisionModelClient = {
		provider: "typesafe-jev",
		model: "jev-mock",
		async decide(req: DecisionRequest): Promise<DecisionResponse> {
			requests.push(req);
			const scores = handler(req);
			const answers: DecisionResponse["answers"] = {};
			for (const key of Object.keys(req.questions)) {
				const s = scores[key] ?? 0;
				answers[key] = {
					type: "score",
					score: s,
					confidence: 0.9,
					legend: { "0": "ignore", "1": "queue", "2": "urgent" },
					probabilities: { "0": s < 0.5 ? 0.9 : 0.05, "1": s >= 0.5 && s < 1.5 ? 0.9 : 0.05, "2": s >= 1.5 ? 0.9 : 0.05 },
				};
			}
			return {
				answers,
				inputTokens: 450,
				outputTokens: 0,
				latencyMs: 12,
				provider: "typesafe-jev",
				model: "jev-mock",
			};
		},
	};
	return { client, requests };
}

describe("PushFeedController (Arm C Jev-scored Personalized Feed)", () => {
	it("routes 1 post across all active agents in 1 Jev call, filters noise, nudges at batch K=3, and pop-pushes urgent drops in hybrid mode", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-hybrid";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-pack", role: "worker" });
		putAgent(store, runId, { id: "agt_client", handle: "worker-client", role: "worker" });
		putAgent(store, runId, { id: "agt_docs", handle: "worker-docs", role: "worker" });

		let now = 100_000;
		const clientSteers: string[] = [];
		const docsSteers: string[] = [];

		const { client: jev, requests } = makeMockJev((req) => {
			const state = String(req.state);
			const out: Record<string, number> = {};
			for (const [k, q] of Object.entries(req.questions)) {
				const inst = q.instructions;
				if (inst.includes("worker-client")) {
					if (state.includes("URGENT_PROTOCOL_BREAK")) out[k] = 1.9;
					else if (state.includes("client-relevant")) out[k] = 1.1;
					else out[k] = 0.1;
				} else {
					out[k] = 0.05; // irrelevant to worker-docs
				}
			}
			return out;
		});

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: {
				mode: "jev-feed",
				feedInterruptDelivery: "hybrid",
				feedBatchSize: 3,
				feedMinToolsBeforeNudge: 0,
				feedQueueThreshold: 0.65,
				feedUrgentThreshold: 1.55,
				feedSeedOnSpawn: false,
				minGapMs: 60_000,
			},
			isAgentParked: () => false,
			resolveHandle: (id) => store.get("agents", id)?.handle,
			now: () => now,
		});

		controller.registerAgent({
			agentId: "agt_client",
			handle: mockHandle("agt_client", { steer: async (m) => { clientSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
			taskBrief: "Implement dulwich/client.py transport",
		});
		controller.registerAgent({
			agentId: "agt_docs",
			handle: mockHandle("agt_docs", { steer: async (m) => { docsSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
			taskBrief: "Edit Sphinx docs/conf.py",
		});
		controller.onOuterTurnStart("agt_client");
		controller.onOuterTurnStart("agt_docs");

		// Post 1 & Post 2: relevant to agt_client (normal=1.1), irrelevant to agt_docs -> queued quietly, 0 interrupts!
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-pack", channel: "swarm", visibility: "global", kind: "discovery", topic: "t1", body: "client-relevant note #1" });
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-pack", channel: "swarm", visibility: "global", kind: "discovery", topic: "t2", body: "client-relevant note #2" });
		await controller.flushPendingRoutes();

		expect(requests.length).toBe(2); // Exactly 1 Jev request per post!
		expect(controller.feed.peekStatus("agt_client").count).toBe(2);
		expect(controller.feed.peekStatus("agt_docs").count).toBe(0);
		expect(clientSteers.length).toBe(0);
		expect(docsSteers.length).toBe(0);

		// Post 3: crosses K=3 -> hybrid mode sends a compact 1-line NUDGE (does NOT pop yet!).
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-pack", channel: "swarm", visibility: "global", kind: "update", topic: "t3", body: "client-relevant note #3" });
		await controller.flushPendingRoutes();

		expect(clientSteers.length).toBe(1);
		expect(clientSteers[0]).toContain("3 relevant unread updates");
		expect(clientSteers[0]).toContain("Call board_feed()");
		expect(controller.feed.peekStatus("agt_client").count).toBe(3); // Still queued until board_feed()!

		// Agent calls board_feed() -> pops all 3 cleanly.
		const popped = controller.readFeed("agt_client", { limit: 8 });
		expect(popped?.items.length).toBe(3);
		expect(controller.feed.peekStatus("agt_client").count).toBe(0);

		// Post 4: URGENT drop (score 1.9 >= 1.55) -> hybrid mode directly POP-PUSHES compact snippet immediately!
		now += 5_000; // Even within normal 60s minGapMs, urgent bypasses normal cooldown!
		const pUrgent = board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-pack", channel: "swarm", visibility: "global", kind: "blocker", topic: "proto", body: "URGENT_PROTOCOL_BREAK in pkt-line" });
		await controller.flushPendingRoutes();

		expect(clientSteers.length).toBe(2);
		expect(clientSteers[1]).toContain(pUrgent.id);
		expect(clientSteers[1]).toContain("URGENT");
		expect(controller.feed.peekStatus("agt_client").count).toBe(0); // Popped on push!
		expect(controller.feed.hasSeen("agt_client", pUrgent.id)).toBe(true);
		expect(docsSteers.length).toBe(0); // Still 0 spam for unrelated worker!

		controller.dispose();
	});

	it("seeds newly spawned agents with 1 reverse Jev call over recent unseen posts only", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-seed";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_a", handle: "worker-a", role: "worker" });
		putAgent(store, runId, { id: "agt_late", handle: "worker-late", role: "worker" });

		const p1 = board.publish({ runId, authorAgentId: "agt_a", authorHandle: "worker-a", channel: "swarm", visibility: "global", kind: "discovery", topic: "pack", body: "pack index v2 format" });
		const p2 = board.publish({ runId, authorAgentId: "agt_a", authorHandle: "worker-a", channel: "swarm", visibility: "global", kind: "update", topic: "misc", body: "unrelated changelog" });

		const { client: jev, requests } = makeMockJev((req) => {
			const out: Record<string, number> = {};
			for (const [k, q] of Object.entries(req.questions)) {
				out[k] = q.instructions.includes(p1.id) ? 1.2 : 0.1;
			}
			return out;
		});

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: { mode: "jev-feed", feedSeedOnSpawn: true, feedBatchSize: 3 },
			isAgentParked: () => false,
		});

		// Mark p2 already seen before spawn; only p1 should be evaluated and queued.
		controller.markSeen("agt_late", [p2.id]);
		controller.registerAgent({
			agentId: "agt_late",
			handle: mockHandle("agt_late"),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
		});
		controller.onOuterTurnStart("agt_late", { prompt: "Implement pack index reader in dulwich/pack.py" });
		await controller.flushPendingRoutes();

		expect(requests.length).toBe(1);
		expect(Object.keys(requests[0]!.questions)).toHaveLength(1); // Only unseen p1!
		expect(controller.feed.peekStatus("agt_late").topEntries.map((e) => e.postId)).toEqual([p1.id]);

		// Free MCP piggyback adds only a tiny 1-line counter, not full post text.
		const pig = controller.appendMcpPiggyback("agt_late", "swarm_users", { text: "Users: 2" });
		expect(pig.text).toContain("1 relevant unread update");
		expect(pig.text).toContain("call board_feed()");
		expect(pig.text).not.toContain("pack index v2 format");

		controller.dispose();
	});

	it("handles Claude hook .ack commit, ACP post-tool_result checkpoint-resume, and heuristic fallback on Jev failure", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-paths";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-a", role: "worker" });
		putAgent(store, runId, { id: "agt_claude", handle: "worker-claude", role: "worker" });
		putAgent(store, runId, { id: "agt_acp", handle: "worker-acp", role: "worker" });

		const failingJev: DecisionModelClient = {
			provider: "typesafe-jev",
			model: "jev-fail",
			async decide() {
				throw new Error("Jev 503 unavailable");
			},
		};

		let acpInterrupted = 0;
		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: failingJev,
			policy: { mode: "jev-feed", feedInterruptDelivery: "hybrid", feedSeedOnSpawn: false },
			isAgentParked: () => false,
		});

		const hookFile = controller.resolveClaudeHookFile("agt_claude");
		controller.registerAgent({
			agentId: "agt_claude",
			handle: mockHandle("agt_claude"),
			driverKind: "claude-cli",
			supportsSteer: false,
			supportsResume: true,
			hookFile,
			role: "worker",
			taskBrief: "Implement dulwich/client.py",
		});
		controller.registerAgent({
			agentId: "agt_acp",
			handle: mockHandle("agt_acp", { interrupt: async () => { acpInterrupted += 1; } }),
			driverKind: "agy-acp",
			supportsSteer: false,
			supportsResume: true,
			role: "worker",
			taskBrief: "Implement dulwich/pack.py",
		});
		controller.onOuterTurnStart("agt_claude");
		controller.onOuterTurnStart("agt_acp");

		// Update recentFiles via driver.tool_call and simulate in-flight tool on ACP agent.
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "c1", argsPreview: '{"Path":"dulwich/pack.py"}', isMcp: false }, "agt_acp");
		expect(extractPathsFromArgsPreview('{"Path":"dulwich/pack.py"}')).toEqual(["dulwich/pack.py"]);

		// Publish urgent @mention to both -> Claude gets drop-file (unpopped until .ack), ACP arms until tool_result!
		const p = board.publish({
			runId,
			authorAgentId: "agt_author",
			authorHandle: "worker-a",
			channel: "swarm",
			visibility: "global",
			kind: "blocker",
			topic: "urgent",
			body: "Critical fix for dulwich/client.py and dulwich/pack.py",
			mentions: ["agt_claude", "agt_acp"],
		});
		await controller.flushPendingRoutes();

		// Claude hook drop-file written, post NOT yet marked seen until .ack arrives!
		const drop = JSON.parse(readFileSync(hookFile, "utf8")) as { deliveryId: string; text: string };
		expect(drop.text).toContain(p.id);
		expect(controller.feed.hasSeen("agt_claude", p.id)).toBe(false);

		// Simulate Claude PostToolUse writing .ack -> commits pop & markSeen!
		writeFileSync(`${hookFile}.ack`, drop.deliveryId, "utf8");
		bus.emit(runId, "driver.tool_result", { tool: "bash", callId: "x1", isError: false, isMcp: false }, "agt_claude");
		expect(controller.feed.hasSeen("agt_claude", p.id)).toBe(true);
		expect(controller.feed.peekStatus("agt_claude").count).toBe(0);

		// ACP was NOT interrupted while c1 was in flight.
		expect(acpInterrupted).toBe(0);
		expect(controller.hasPendingCheckpoint("agt_acp")).toBe(false);

		// Finish c1 -> now ACP triggers checkpoint interrupt, commits pop on commitCheckpointYield!
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "c1", isError: false, isMcp: false }, "agt_acp");
		expect(acpInterrupted).toBe(1);
		expect(controller.hasPendingCheckpoint("agt_acp")).toBe(true);
		expect(controller.feed.hasSeen("agt_acp", p.id)).toBe(false);

		const committed = controller.commitCheckpointYield("agt_acp");
		expect(committed?.text).toContain(p.id);
		expect(controller.feed.hasSeen("agt_acp", p.id)).toBe(true);

		// Publish non-mention post touching dulwich/pack.py -> Jev fails, heuristic fallback scores & routes it!
		const pFallback = board.publish({
			runId,
			authorAgentId: "agt_author",
			authorHandle: "worker-a",
			channel: "swarm",
			visibility: "global",
			kind: "blocker",
			topic: "pack",
			body: "dulwich/pack.py checksum mismatch on thin packs",
		});
		await controller.flushPendingRoutes();
		const routedEvents = store.events(runId).filter((e) => e.type === "board.feed_routed" && e.data.postId === pFallback.id);
		expect(routedEvents.length).toBe(1);
		expect(routedEvents[0]!.data.scorer).toBe("heuristic_fallback");
		expect(controller.feed.isQueued("agt_acp", pFallback.id) || controller.feed.hasSeen("agt_acp", pFallback.id)).toBe(true);

		controller.dispose();
	});

	it("chunks large swarms across Jev calls and respects nudge_only delivery mode", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-chunk";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-author", role: "worker" });
		const { client: jev, requests } = makeMockJev((req) => {
			const out: Record<string, number> = {};
			for (const k of Object.keys(req.questions)) out[k] = 1.8; // urgent for all 5
			return out;
		});

		const steers: string[] = [];
		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: {
				mode: "jev-feed",
				feedInterruptDelivery: "nudge_only",
				feedJevChunkSize: 2,
				feedSeedOnSpawn: false,
			},
			isAgentParked: () => false,
		});

		for (let i = 0; i < 5; i++) {
			const aid = `agt_w${i}`;
			putAgent(store, runId, { id: aid, handle: `w${i}`, role: "worker" });
			controller.registerAgent({
				agentId: aid,
				handle: mockHandle(aid, { steer: async (m) => { steers.push(m); } }),
				driverKind: "codex-app-server",
				supportsSteer: true,
				supportsResume: true,
				role: "worker",
			});
			controller.onOuterTurnStart(aid);
		}

		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "blocker", topic: "all", body: "Global breaking change" });
		await controller.flushPendingRoutes();

		// 5 candidate agents with chunkSize=2 -> ceil(5/2) = 3 parallel Jev calls!
		expect(requests.length).toBe(3);
		// nudge_only sends 1-line nudges (keeps items queued until board_feed() is called).
		expect(steers.length).toBe(5);
		expect(steers[0]).toContain("Call board_feed()");
		expect(controller.feed.peekStatus("agt_w0").count).toBe(1);

		const routed = store.events(runId).filter((e) => e.type === "board.feed_routed");
		expect(routed[0]!.data.jevRequests).toBe(3);

		controller.dispose();
	});

	it("does not trigger batch at 2 posts via relevanceMass, never re-nudges stale queue on tick(), and only bypasses Jev for direct replies to own post", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-delta";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_a", handle: "worker-a", role: "worker" });
		putAgent(store, runId, { id: "agt_b", handle: "worker-b", role: "worker" });
		putAgent(store, runId, { id: "agt_c", handle: "worker-c", role: "worker" });

		let now = 100_000;
		const aSteers: string[] = [];
		const bSteers: string[] = [];

		const { client: jev } = makeMockJev((req) => {
			const state = String(req.state);
			const out: Record<string, number> = {};
			for (const [k, q] of Object.entries(req.questions)) {
				if (state.includes("high-normal")) out[k] = 1.5; // two of these sum to 3.0, still must NOT fire at batchSize=3!
				else if (state.includes("reply-to-b")) out[k] = 0.2; // irrelevant to A when C replies to B
				else out[k] = 0.1;
			}
			return out;
		});

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: {
				mode: "jev-feed",
				feedInterruptDelivery: "hybrid",
				feedBatchSize: 3,
				feedMinToolsBeforeNudge: 0,
				feedQueueThreshold: 0.65,
				feedUrgentThreshold: 1.55,
				feedSeedOnSpawn: false,
				minGapMs: 60_000,
			},
			isAgentParked: () => false,
			now: () => now,
		});

		controller.registerAgent({
			agentId: "agt_a",
			handle: mockHandle("agt_a", { steer: async (m) => { aSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
		});
		controller.registerAgent({
			agentId: "agt_b",
			handle: mockHandle("agt_b", { steer: async (m) => { bSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
		});
		controller.onOuterTurnStart("agt_a");
		controller.onOuterTurnStart("agt_b");

		// 2 posts scored 1.5 each (sum=3.0, count=2 < batchSize=3) -> MUST NOT trigger nudge!
		board.publish({ runId, authorAgentId: "agt_c", authorHandle: "worker-c", channel: "swarm", visibility: "global", kind: "discovery", topic: "t1", body: "high-normal 1" });
		board.publish({ runId, authorAgentId: "agt_c", authorHandle: "worker-c", channel: "swarm", visibility: "global", kind: "discovery", topic: "t2", body: "high-normal 2" });
		await controller.flushPendingRoutes();
		expect(controller.feed.peekStatus("agt_a").count).toBe(2);
		expect(aSteers.length).toBe(0);

		// 3rd post -> reaches count=3 -> fires 1 nudge!
		board.publish({ runId, authorAgentId: "agt_c", authorHandle: "worker-c", channel: "swarm", visibility: "global", kind: "discovery", topic: "t3", body: "high-normal 3" });
		await controller.flushPendingRoutes();
		expect(aSteers.length).toBe(1);

		// Advance clock past minGapMs and call tick() repeatedly with NO new arrivals -> MUST NOT re-nudge!
		now += 120_000;
		controller.tick();
		now += 120_000;
		controller.tick();
		expect(aSteers.length).toBe(1);

		// Thread test: A posts root, B replies to A (direct reply -> urgent for A), then C replies to B
		// (direct reply to B -> urgent for B, NOT urgent bypass for A!).
		const aBefore = aSteers.length;
		const bBefore = bSteers.length;
		const root = board.publish({ runId, authorAgentId: "agt_a", authorHandle: "worker-a", channel: "swarm", visibility: "global", kind: "question", topic: "q", body: "root question" });
		await controller.flushPendingRoutes();
		const repB = board.publish({ runId, authorAgentId: "agt_b", authorHandle: "worker-b", channel: "swarm", visibility: "global", kind: "update", topic: "q", body: "reply to A", replyToId: root.id });
		await controller.flushPendingRoutes();
		expect(aSteers.length).toBe(aBefore + 1); // Direct reply to A's post -> urgent for A!

		now += 30_000;
		board.publish({ runId, authorAgentId: "agt_c", authorHandle: "worker-c", channel: "swarm", visibility: "global", kind: "update", topic: "q", body: "reply-to-b follow up", replyToId: repB.id });
		await controller.flushPendingRoutes();
		expect(bSteers.length).toBe(bBefore + 1); // Direct reply to B's post -> urgent for B!
		expect(aSteers.length).toBe(aBefore + 1); // A did NOT get spammed as urgent (Jev scored it 0.2)!

		controller.dispose();
	});

	it("bounds concurrent Jev calls via semaphore and falls back per-chunk without discarding sibling chunk scores", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-sem";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-author", role: "worker" });
		let inFlight = 0;
		let maxInFlight = 0;
		let callIndex = 0;
		const partialFailJev: DecisionModelClient = {
			provider: "typesafe-jev",
			model: "jev-mock",
			async decide(req: DecisionRequest): Promise<DecisionResponse> {
				inFlight += 1;
				if (inFlight > maxInFlight) maxInFlight = inFlight;
				const myCall = ++callIndex;
				await new Promise((r) => setTimeout(r, 15));
				inFlight -= 1;
				// Fail chunk #2 only; chunk #1 succeeds with score 1.2!
				if (myCall === 2) throw new Error("transient 502 on chunk 2");
				const answers: DecisionResponse["answers"] = {};
				for (const k of Object.keys(req.questions)) {
					answers[k] = { type: "score", score: 1.2, confidence: 0.9, legend: {}, probabilities: {} };
				}
				return { answers, inputTokens: 200, outputTokens: 0, latencyMs: 15, provider: "typesafe-jev", model: "jev-mock" };
			},
		};

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: partialFailJev,
			policy: {
				mode: "jev-feed",
				feedJevChunkSize: 2,
				feedMaxConcurrentJevCalls: 2,
				feedSeedOnSpawn: false,
			},
			isAgentParked: () => false,
		});

		for (let i = 0; i < 4; i++) {
			const aid = `agt_w${i}`;
			putAgent(store, runId, { id: aid, handle: `w${i}`, role: "worker" });
			controller.registerAgent({
				agentId: aid,
				handle: mockHandle(aid),
				driverKind: "codex-app-server",
				supportsSteer: true,
				supportsResume: true,
				role: "worker",
				taskBrief: i >= 2 ? "Work on dulwich/pack.py" : "Work on unrelated docs",
				ownedPaths: i >= 2 ? ["dulwich/pack.py"] : [],
			});
			controller.onOuterTurnStart(aid);
		}

		// Burst 3 posts -> 6 total chunks, must never exceed maxConcurrentJevCalls=2!
		const p1 = board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "blocker", topic: "pack", body: "dulwich/pack.py header change" });
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "update", topic: "x", body: "burst 2" });
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "update", topic: "y", body: "burst 3" });
		await controller.flushPendingRoutes();

		expect(maxInFlight).toBeLessThanOrEqual(2);
		const p1Route = store.events(runId).find((e) => e.type === "board.feed_routed" && e.data.postId === p1.id);
		expect(p1Route?.data.scorer).toBe("mixed");
		expect(p1Route?.data.jevRequests).toBe(2);
		// Chunk 1 kept Jev score (1.2 -> enqueued even though taskBrief was "unrelated docs"),
		// while Chunk 2 fell back to heuristic (dulwich/pack.py matched -> enqueued!).
		expect(controller.feed.isQueued("agt_w0", p1.id)).toBe(true);
		expect(controller.feed.isQueued("agt_w2", p1.id)).toBe(true);

		controller.dispose();
	});

	it("SwarmOS end-to-end wiring: passes childPrompt + ownedPaths (not board digest) into Jev profile and board_feed(peek=true) does NOT pop through MCP wrapper", async () => {
		const dir = makeTempDir();
		const seed = join(dir, "repo");
		const runDir = join(dir, "run");
		mkdirSync(seed, { recursive: true });
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(seed, "README.md"), "# test\n", "utf8");
		execFileSync("git", ["init", "-q"], { cwd: seed });
		execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: seed });
		execFileSync("git", ["config", "user.name", "t"], { cwd: seed });
		execFileSync("git", ["add", "-A"], { cwd: seed });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: seed });

		const store = new SqliteStore(":memory:");
		const jevStates: string[] = [];
		const { client: jev } = makeMockJev((req) => {
			jevStates.push(String(req.state));
			const out: Record<string, number> = {};
			for (const k of Object.keys(req.questions)) out[k] = 1.2;
			return out;
		});

		let peekRes: { text: string; data?: Record<string, unknown> } | undefined;
		let popRes1: { text: string; data?: Record<string, unknown> } | undefined;
		let popRes2: { text: string; data?: Record<string, unknown> } | undefined;
		let osRef!: SwarmOS;

		const driver: WorkerDriver = {
			id: "mock-e2e",
			kind: "codex-app-server",
			capabilities: { supportsSteer: true, supportsResume: true, supportsOutputSchema: false, supportsMcpHttp: false },
			async healthCheck() {
				return { driverId: "mock-e2e", kind: "codex-app-server", ok: true };
			},
			async spawn(spec: WorkerSpawnSpec): Promise<WorkerSession> {
				return {
					sessionId: `sess-${spec.agentId}`,
					driverId: "mock-e2e",
					async runTurn(): Promise<WorkerTurnResult> {
						const byName = new Map((spec.tools ?? []).map((t) => [t.name, t]));
						const ctx = { runId: spec.runId, agentId: spec.agentId, role: spec.role, signal: new AbortController().signal };
						if (spec.role === "planner") {
							// Publish a global post so both board pulse AND spawn seeding exist when child spawns.
							osRef.board.publish({
								runId: osRef.runId,
								authorAgentId: spec.agentId,
								authorHandle: "root-planner",
								channel: "swarm",
								visibility: "global",
								kind: "discovery",
								topic: "client",
								body: "Shared wire contract for dulwich/client.py",
							});
							const spawnTool = byName.get("spawn_agents")!;
							const awaitTool = byName.get("await_agents")!;
							await spawnTool.execute(
								{
									agents: [
										{
											role: "worker",
											handle: "child-client",
											prompt: "Implement HTTP authentication in dulwich/client.py",
											owned_paths: ["dulwich/client.py"],
										},
									],
								},
								ctx,
							);
							await awaitTool.execute({}, ctx);
							return { status: "completed", finalText: "planner done", usage: {} };
						}
						// Child worker: wait briefly for async spawn-seeding Jev mock to settle, then test board_feed(peek=true) vs peek=false!
						await new Promise((r) => setTimeout(r, 40));
						const feedT = byName.get("board_feed")!;
						peekRes = await feedT.execute({ peek: true, limit: 5 }, ctx);
						popRes1 = await feedT.execute({ peek: false, limit: 5 }, ctx);
						popRes2 = await feedT.execute({ peek: false, limit: 5 }, ctx);
						return { status: "completed", finalText: "child done", usage: {} };
					},
					async steer() {},
					async close() {},
				};
			},
		};

		const router = new DriverQuotaRouter({
			drivers: [{ driver, config: { id: "mock-e2e", kind: "codex-app-server", maxConcurrent: 4 } }],
			roles: { default: ["mock-e2e"] },
		});

		osRef = await SwarmOS.create({
			runDir,
			workspace: seed,
			topology: "recursive-planners",
			goal: { title: "Arm C e2e", text: "Test child brief + peek wiring" },
			boardPushMode: "jev-feed",
			boardPushPolicy: { feedSeedOnSpawn: true, feedBatchSize: 3 },
			decisionClient: jev,
			store,
			router,
		});

		try {
			const planner = await osRef.spawnWorker({
				role: "planner",
				handle: "root-planner",
				taskBrief: "Coordinate dulwich implementation",
				toolScope: { board: "read-write", spawnAgents: true },
			});
			await planner.runTurn("Coordinate dulwich implementation");
			await planner.close();

			// Verify Bug #1 fix: Jev saw the child's REAL taskBrief and ownedPaths, NOT "Board pulse (...)"!
			const childSeedState = jevStates.find((s) => s.includes("child-client"));
			expect(childSeedState).toBeTruthy();
			expect(childSeedState).toContain("Implement HTTP authentication in dulwich/client.py");
			expect(childSeedState).toContain("owned=[dulwich/client.py]");
			expect(childSeedState).not.toContain('task="Board pulse');

			// Verify Bug #2 fix: board_feed(peek=true) went through SwarmOS MCP wrapper WITHOUT popping!
			expect(peekRes?.data?.emptyResult).toBe(false);
			expect(peekRes?.data?.poppedCount).toBe(0);
			expect(peekRes?.data?.returnedPostIds).toBeUndefined();
			expect(Array.isArray(peekRes?.data?.previewedPostIds)).toBe(true);

			// Subsequent real pop MUST still return the post, and the third call MUST be empty!
			expect(popRes1?.data?.emptyResult).toBe(false);
			expect(popRes1?.data?.poppedCount).toBe(1);
			expect(popRes2?.data?.emptyResult).toBe(true);
			expect(popRes2?.data?.poppedCount).toBe(0);
		} finally {
			await osRef.dispose();
		}
	});

	it("includes parent-post context on replies, re-routes meaningful edits without re-surfacing typos, and alerts prior readers on outdated retractions while pruning unread queues", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-edits";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-pack", role: "worker" });
		putAgent(store, runId, { id: "agt_reader", handle: "worker-reader", role: "worker" });
		putAgent(store, runId, { id: "agt_unread", handle: "worker-unread", role: "worker" });

		const seenStates: string[] = [];
		const readerSteers: string[] = [];
		const unreadSteers: string[] = [];

		const { client: jev } = makeMockJev((req) => {
			const state = String(req.state);
			seenStates.push(state);
			const out: Record<string, number> = {};
			for (const [k, q] of Object.entries(req.questions)) {
				if (state.includes("POST MARKED OUTDATED/RETRACTED")) {
					out[k] = 1.9; // urgent retraction for prior reader!
				} else if (state.includes("TYPO_ONLY")) {
					out[k] = 0.1; // trivial edit -> ignore!
				} else if (state.includes("MAJOR_CONTRACT_CHANGE")) {
					out[k] = 1.2; // meaningful edit -> re-queue!
				} else {
					out[k] = 1.1; // initial post relevant to both
				}
			}
			return out;
		});

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: { mode: "jev-feed", feedInterruptDelivery: "hybrid", feedBatchSize: 3, feedSeedOnSpawn: false },
			isAgentParked: () => false,
		});

		controller.registerAgent({
			agentId: "agt_reader",
			handle: mockHandle("agt_reader", { steer: async (m) => { readerSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
			taskBrief: "Implement dulwich/client.py",
		});
		controller.registerAgent({
			agentId: "agt_unread",
			handle: mockHandle("agt_unread", { steer: async (m) => { unreadSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
			taskBrief: "Implement dulwich/repo.py",
		});
		controller.onOuterTurnStart("agt_reader");
		controller.onOuterTurnStart("agt_unread");

		// 1. Initial post queued for both; agt_reader pops it (now seen), agt_unread leaves it unread in queue.
		const p = board.publish({
			runId,
			authorAgentId: "agt_author",
			authorHandle: "worker-pack",
			channel: "swarm",
			visibility: "global",
			kind: "discovery",
			topic: "wire",
			body: "Original wire framing spec v1",
		});
		await controller.flushPendingRoutes();
		expect(controller.readFeed("agt_reader")?.postIds).toEqual([p.id]);
		expect(controller.feed.hasSeen("agt_reader", p.id)).toBe(true);
		expect(controller.feed.isQueued("agt_unread", p.id)).toBe(true);

		// 2. Short reply includes parent post snippet in Jev state!
		board.publish({
			runId,
			authorAgentId: "agt_author",
			authorHandle: "worker-pack",
			channel: "swarm",
			visibility: "global",
			kind: "update",
			topic: "wire",
			replyToId: p.id,
			body: "Fixed in commit abc",
		});
		await controller.flushPendingRoutes();
		const replyState = seenStates.find((s) => s.includes("Fixed in commit abc"));
		expect(replyState).toContain(`Replying to [${p.id}]`);
		expect(replyState).toContain("Original wire framing spec v1");

		// 3. Trivial edit -> deterministic substantive-edit gate skips it completely (0 Jev calls, stays seen)!
		board.edit({ postId: p.id, authorAgentId: "agt_author", body: "Original wire framing spec v1." });
		await controller.flushPendingRoutes();
		expect(controller.feed.isQueued("agt_reader", p.id)).toBe(false);
		expect(controller.feed.hasSeen("agt_reader", p.id)).toBe(true);

		// 4. Substantive edit -> Jev scores 1.2 -> unmarks seen and re-queues for agt_reader with EDITED tag!
		board.edit({ postId: p.id, authorAgentId: "agt_author", body: "MAJOR_CONTRACT_CHANGE: pkt-line length includes 4 header bytes" });
		await controller.flushPendingRoutes();
		const poppedEdit = controller.readFeed("agt_reader");
		expect(poppedEdit?.postIds).toContain(p.id);
		expect(poppedEdit?.text).toContain("EDITED · ");
		expect(poppedEdit?.text).toContain("MAJOR_CONTRACT_CHANGE");

		// 5. Mark outdated -> agt_unread (never read p) has p pruned silently, while agt_reader (already read p) gets urgent RETRACTED alert!
		board.edit({ postId: p.id, authorAgentId: "agt_author", outdated: true, outdatedReason: "superseded by v2 framing" });
		await controller.flushPendingRoutes();

		expect(controller.feed.isQueued("agt_unread", p.id)).toBe(false);
		expect(unreadSteers.length).toBe(0);
		expect(readerSteers.length).toBe(1);
		expect(readerSteers[0]).toContain("OUTDATED/RETRACTED");
		expect(readerSteers[0]).toContain("superseded by v2 framing");

		controller.dispose();
	});

	it("scales batch threshold adaptively with arrival volume, respects feedMinToolsBeforeNudge, and protects long-running bash while pruning orphaned read_file calls", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-adaptive";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-author", role: "worker" });
		putAgent(store, runId, { id: "agt_quiet", handle: "worker-quiet", role: "worker" });
		putAgent(store, runId, { id: "agt_acp", handle: "worker-acp", role: "worker" });

		let now = 200_000;
		const quietSteers: string[] = [];
		let acpInterrupts = 0;

		const { client: jev } = makeMockJev((req) => {
			const out: Record<string, number> = {};
			for (const k of Object.keys(req.questions)) out[k] = 1.1; // normal relevant
			return out;
		});

		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: jev,
			policy: {
				mode: "jev-feed",
				feedInterruptDelivery: "hybrid",
				// No fixed feedBatchSize -> adaptive!
				feedMinToolsBeforeNudge: 5,
				feedSeedOnSpawn: false,
				minGapMs: 60_000,
			},
			isAgentParked: () => false,
			now: () => now,
		});

		controller.registerAgent({
			agentId: "agt_quiet",
			handle: mockHandle("agt_quiet", { steer: async (m) => { quietSteers.push(m); } }),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
		});
		controller.registerAgent({
			agentId: "agt_acp",
			handle: mockHandle("agt_acp", { interrupt: async () => { acpInterrupts += 1; } }),
			driverKind: "agy-acp",
			supportsSteer: false,
			supportsResume: true,
			role: "worker",
		});
		controller.onOuterTurnStart("agt_quiet");
		controller.onOuterTurnStart("agt_acp");

		// 1. Quiet feed: 1 relevant post -> threshold = 1, BUT agent has done 0 local tools (< minToolsBeforeNudge=5) -> NO nudge yet!
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "discovery", topic: "q1", body: "quiet post 1" });
		await controller.flushPendingRoutes();
		expect(controller.computeBatchThreshold("agt_quiet", now)).toBe(1);
		expect(quietSteers.length).toBe(0);

		// Simulate 4 local tool calls -> still below 5, no nudge.
		for (let i = 1; i <= 4; i++) {
			bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: `q-${i}`, isMcp: false }, "agt_quiet");
			bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: `q-${i}`, isError: false, isMcp: false }, "agt_quiet");
		}
		expect(quietSteers.length).toBe(0);

		// 5th local tool finishes -> now crosses minToolsBeforeNudge=5 and fires the 1-post quiet nudge!
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "q-5", isMcp: false }, "agt_quiet");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "q-5", isError: false, isMcp: false }, "agt_quiet");
		expect(quietSteers.length).toBe(1);

		// 2. Busy burst: 12 posts arrive rapidly -> adaptive threshold climbs from 1 up to 6!
		now += 65_000;
		for (let i = 0; i < 12; i++) {
			board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "discovery", topic: `b${i}`, body: `burst post ${i}` });
		}
		await controller.flushPendingRoutes();
		expect(controller.computeBatchThreshold("agt_quiet", now)).toBeGreaterThanOrEqual(5);

		// 3. Shell-safe orphaned callId test on agt_acp:
		// Orphaned read_file (never emits tool_result), followed by a completed read_file, then next wave tool_call/result -> orphaned read_file MUST be pruned!
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "orphan-read", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "ok-read-1", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "ok-read-1", isError: false, isMcp: false }, "agt_acp");
		// Start next wave -> prunes orphan-read!
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "ok-read-2", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "ok-read-2", isError: false, isMcp: false }, "agt_acp");

		// Urgent @mention now fires checkpoint interrupt cleanly (NOT stuck on orphan-read!).
		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "blocker", topic: "u1", body: "@worker-acp urgent 1", mentions: ["agt_acp"] });
		await controller.flushPendingRoutes();
		expect(acpInterrupts).toBe(1);
		controller.commitCheckpointYield("agt_acp");

		// Now test long-running bash command: MUST NOT be pruned even if another tool finishes!
		now += 30_000;
		bus.emit(runId, "driver.tool_call", { tool: "bash", callId: "long-pytest", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "side-read", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "side-read", isError: false, isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "side-read-2", isMcp: false }, "agt_acp");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "side-read-2", isError: false, isMcp: false }, "agt_acp");

		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "blocker", topic: "u2", body: "@worker-acp urgent 2", mentions: ["agt_acp"] });
		await controller.flushPendingRoutes();
		// Still 1 — long-pytest is protected!
		expect(acpInterrupts).toBe(1);

		// Once long-pytest finishes, armed urgent interrupt fires immediately!
		bus.emit(runId, "driver.tool_result", { tool: "bash", callId: "long-pytest", isError: false, isMcp: false }, "agt_acp");
		expect(acpInterrupts).toBe(2);

		controller.dispose();
	});

	it("shortlists large swarms to feedMaxJevCandidatesPerPost, falls back on semaphore queue overflow, skips typo edits without Jev, protects slow non-shell tools, and avoids edit-vs-read races", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-jev-scale-safety";
		const runDir = makeTempDir();

		putAgent(store, runId, { id: "agt_author", handle: "worker-author", role: "worker" });

		// 1. Shortlist + semaphore queue overflow + queueWaitMs telemetry
		let releaseFirst!: () => void;
		let jevCalls = 0;
		const slowJev: DecisionModelClient = {
			provider: "typesafe-jev",
			model: "jev-slow",
			async decide(req: DecisionRequest): Promise<DecisionResponse> {
				jevCalls += 1;
				if (jevCalls === 1) {
					await new Promise<void>((r) => { releaseFirst = r; });
				} else {
					await new Promise((r) => setTimeout(r, 15));
				}
				const answers: DecisionResponse["answers"] = {};
				for (const k of Object.keys(req.questions)) {
					answers[k] = { type: "score", score: 1.1, confidence: 0.9, legend: {}, probabilities: {} };
				}
				return { answers, inputTokens: 300, outputTokens: 0, latencyMs: 15, provider: "typesafe-jev", model: "jev-slow" };
			},
		};

		let now = 300_000;
		let acpInterrupts = 0;
		const controller = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: slowJev,
			policy: {
				mode: "jev-feed",
				feedMaxJevCandidatesPerPost: 5,
				feedJevChunkSize: 5,
				feedMaxConcurrentJevCalls: 1,
				feedMaxPendingJevCalls: 1, // 1 active + 1 queued -> 3rd burst post overflows instantly to heuristic!
				feedSeedOnSpawn: false,
			},
			isAgentParked: () => false,
			now: () => now,
		});

		// Register 12 agents (exceeds shortlist=5)
		for (let i = 0; i < 12; i++) {
			const aid = `agt_w${i}`;
			putAgent(store, runId, { id: aid, handle: `w${i}`, role: "worker" });
			controller.registerAgent({
				agentId: aid,
				handle: mockHandle(aid, i === 0 ? { interrupt: async () => { acpInterrupts += 1; } } : {}),
				driverKind: i === 0 ? "agy-acp" : "codex-app-server",
				supportsSteer: i !== 0,
				supportsResume: true,
				role: "worker",
				taskBrief: `Work on module_${i}.py`,
				ownedPaths: [`pkg/module_${i}.py`],
			});
			controller.onOuterTurnStart(aid);
		}

		// Burst 3 posts while post #1 holds the single Jev slot:
		// post #1 runs on Jev (shortlisted to 5/12 agents = 1 Jev call!), post #2 waits in slot 1, post #3 overflows immediately to heuristic!
		const p1 = board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "discovery", topic: "m0", body: "pkg/module_0.py contract details for swarm" });
		const p2 = board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "discovery", topic: "m1", body: "pkg/module_1.py contract details for swarm" });
		const p3 = board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "discovery", topic: "m2", body: "pkg/module_2.py contract details for swarm" });

		// Wait briefly for p3 overflow to settle, then release p1.
		await new Promise((r) => setTimeout(r, 10));
		releaseFirst();
		await controller.flushPendingRoutes();

		const routed = store.events(runId).filter((e) => e.type === "board.feed_routed");
		const r1 = routed.find((e) => e.data.postId === p1.id)!;
		const r3 = routed.find((e) => e.data.postId === p3.id)!;
		expect(r1.data.jevRequests).toBe(1); // Shortlisted 12 -> 5 agents = 1 Jev call!
		expect(typeof r1.data.queueWaitMs).toBe("number");
		expect(r3.data.scorer).toBe("heuristic_fallback"); // Backpressure overflow fell back immediately!

		// 2. Allowlist-only pruning: slow non-shell tool (`web_fetch`) & MCP tool (`isMcp: true`) MUST NOT be pruned!
		bus.emit(runId, "driver.tool_call", { tool: "web_fetch", callId: "slow-fetch", isMcp: false }, "agt_w0");
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "quick-r1", isMcp: false }, "agt_w0");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "quick-r1", isError: false, isMcp: false }, "agt_w0");
		bus.emit(runId, "driver.tool_call", { tool: "read_file", callId: "quick-r2", isMcp: false }, "agt_w0");
		bus.emit(runId, "driver.tool_result", { tool: "read_file", callId: "quick-r2", isError: false, isMcp: false }, "agt_w0");

		board.publish({ runId, authorAgentId: "agt_author", authorHandle: "worker-author", channel: "swarm", visibility: "global", kind: "blocker", topic: "u", body: "@w0 check now", mentions: ["agt_w0"] });
		await controller.flushPendingRoutes();
		expect(acpInterrupts).toBe(0); // Protected slow web_fetch!
		bus.emit(runId, "driver.tool_result", { tool: "web_fetch", callId: "slow-fetch", isError: false, isMcp: false }, "agt_w0");
		expect(acpInterrupts).toBe(1);
		controller.commitCheckpointYield("agt_w0");

		// 3. Edit-vs-read race: agent reads p2 while edit is being scored -> must NOT re-queue!
		controller.markSeen("agt_w1", [p2.id]);
		now += 1000;
		let releaseEditJev!: () => void;
		const raceController = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			decisionClient: {
				provider: "typesafe-jev",
				model: "jev-race",
				async decide(req) {
					await new Promise<void>((r) => { releaseEditJev = r; });
					const answers: DecisionResponse["answers"] = {};
					for (const k of Object.keys(req.questions)) {
						answers[k] = { type: "score", score: 1.8, confidence: 0.9, legend: {}, probabilities: {} };
					}
					return { answers, inputTokens: 100, outputTokens: 0, latencyMs: 5, provider: "typesafe-jev", model: "jev-race" };
				},
			},
			policy: { mode: "jev-feed", feedSeedOnSpawn: false },
			isAgentParked: () => false,
			now: () => now,
		});
		raceController.registerAgent({
			agentId: "agt_w1",
			handle: mockHandle("agt_w1"),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
		});
		raceController.onOuterTurnStart("agt_w1");
		raceController.markSeen("agt_w1", [p2.id]); // seen at 301_000

		now += 500; // edit at 301_500
		board.edit({ postId: p2.id, authorAgentId: "agt_author", body: "Completely rewritten wire specification for pkg/module_1.py with new handshake headers" });
		await new Promise((r) => setTimeout(r, 10));
		now += 200; // agent reads post via board_visit at 301_700 while Jev is still in flight!
		raceController.markSeen("agt_w1", [p2.id]);
		releaseEditJev();
		await raceController.flushPendingRoutes();

		// Must NOT have been re-queued because agent already read it at 301_700 > editTs 301_500!
		expect(raceController.feed.isQueued("agt_w1", p2.id)).toBe(false);
		expect(raceController.feed.hasSeen("agt_w1", p2.id)).toBe(true);

		// 4. Typo edit without Jev (heuristic-only controller) MUST be skipped completely!
		const noJevController = new PushFeedController({
			runId,
			runDir,
			bus,
			store,
			policy: { mode: "jev-feed", feedSeedOnSpawn: false },
			isAgentParked: () => false,
			now: () => now,
		});
		noJevController.registerAgent({
			agentId: "agt_w2",
			handle: mockHandle("agt_w2"),
			driverKind: "codex-app-server",
			supportsSteer: true,
			supportsResume: true,
			role: "worker",
			taskBrief: "Work on pkg/module_2.py",
			ownedPaths: ["pkg/module_2.py"],
		});
		noJevController.onOuterTurnStart("agt_w2");
		const pTypo = board.publish({
			runId,
			authorAgentId: "agt_author",
			authorHandle: "worker-author",
			channel: "swarm",
			visibility: "global",
			kind: "blocker",
			topic: "m2",
			body: "Detailed protocol specification for pkg/module_2.py covering handshake framing, error codes, capability negotiation, and pack checksum verification rules.",
		});
		await noJevController.flushPendingRoutes();
		noJevController.markSeen("agt_w2", [pTypo.id]);

		// Minor 1-word typo fix -> skipped even without Jev!
		board.edit({
			postId: pTypo.id,
			authorAgentId: "agt_author",
			body: "Detailed protocol specification for pkg/module_2.py covering handshake framing, error codes, capability negotiation, and pack checksum verification rule.",
		});
		await noJevController.flushPendingRoutes();
		expect(noJevController.feed.isQueued("agt_w2", pTypo.id)).toBe(false);
		expect(noJevController.feed.hasSeen("agt_w2", pTypo.id)).toBe(true);

		noJevController.dispose();
		raceController.dispose();
		controller.dispose();
	});
});
