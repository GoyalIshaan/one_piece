import { describe, expect, it } from "vitest";
import { type AgentRecord, EventBus, MemoryStore, Redactor } from "@one-piece/core";
import {
	feedTool,
	PersonalizedFeedQueue,
	scorePostHeuristicFallback,
	SwarmBoardService,
	SwarmRedditService,
	swarmRedditTools,
} from "../src/index.ts";

function putAgent(
	store: MemoryStore,
	runId: string,
	agent: { id: string; handle: string; role: AgentRecord["role"]; parentAgentId?: string; subtreeId?: string; boardChannel?: string },
): void {
	const now = Date.now();
	store.put("agents", {
		id: agent.id,
		runId,
		handle: agent.handle,
		role: agent.role,
		driverId: "test",
		workspace: "/tmp/ws",
		parentAgentId: agent.parentAgentId,
		subtreeId: agent.subtreeId,
		boardChannel: agent.boardChannel,
		status: "running",
		turns: 0,
		spent: {},
		createdAt: now,
		updatedAt: now,
	});
}

describe("PersonalizedFeedQueue & board_feed tool (Arm C)", () => {
	it("ranks urgent > relevanceScore > newest, pops on read, and never re-enqueues seen posts", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-feed-1";

		putAgent(store, runId, { id: "agt_me", handle: "worker-client", role: "worker", subtreeId: "sub_a" });
		putAgent(store, runId, { id: "agt_other", handle: "worker-pack", role: "worker", subtreeId: "sub_b" });

		const feed = new PersonalizedFeedQueue({ runId, store });
		const p1 = board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-pack",
			channel: "swarm",
			visibility: "global",
			kind: "discovery",
			topic: "pack",
			body: "pack.py delta framing notes",
		});
		const p2 = board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-pack",
			channel: "swarm",
			visibility: "global",
			kind: "blocker",
			topic: "protocol",
			body: "Breaking pkt-line flush change in protocol.py",
		});
		const p3 = board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-pack",
			channel: "swarm",
			visibility: "global",
			kind: "update",
			topic: "refs",
			body: "refs.py symref helper ready",
		});

		feed.enqueue("agt_me", { postId: p1.id, seq: p1.seq ?? 1, relevanceScore: 1.2, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 100 });
		feed.enqueue("agt_me", { postId: p3.id, seq: p3.seq ?? 3, relevanceScore: 0.8, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 110 });
		feed.enqueue("agt_me", { postId: p2.id, seq: p2.seq ?? 2, relevanceScore: 1.85, urgency: "urgent", reason: "jev_urgent", enqueuedAtMs: 120 });

		const status = feed.peekStatus("agt_me");
		expect(status.count).toBe(3);
		expect(status.urgentCount).toBe(1);
		expect(status.topEntries.map((e) => e.postId)).toEqual([p2.id, p1.id, p3.id]);

		// Peek does not pop.
		const preview = feed.pop("agt_me", { limit: 2, peek: true });
		expect(preview?.postIds).toEqual([p2.id, p1.id]);
		expect(feed.peekStatus("agt_me").count).toBe(3);

		// Pop top 2 removes them and records them in seenPostIds.
		const first = feed.pop("agt_me", { limit: 2 });
		expect(first?.postIds).toEqual([p2.id, p1.id]);
		expect(first?.remainingCount).toBe(1);
		expect(feed.hasSeen("agt_me", p2.id)).toBe(true);
		expect(feed.hasSeen("agt_me", p1.id)).toBe(true);
		expect(feed.isQueued("agt_me", p3.id)).toBe(true);

		// Re-enqueuing an already-popped post is a no-op.
		expect(
			feed.enqueue("agt_me", { postId: p2.id, seq: p2.seq ?? 2, relevanceScore: 2.0, urgency: "urgent", reason: "mention", enqueuedAtMs: 200 }),
		).toBe(false);
		expect(feed.peekStatus("agt_me").count).toBe(1);

		// Final pop drains the queue cleanly.
		const second = feed.pop("agt_me", { limit: 5 });
		expect(second?.postIds).toEqual([p3.id]);
		expect(second?.remainingCount).toBe(0);
		expect(feed.pop("agt_me")).toBeUndefined();
	});

	it("prunes outdated posts, deduplicates markSeen, and evicts lowest-relevance entries above cap", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-feed-cap";

		putAgent(store, runId, { id: "agt_me", handle: "worker-me", role: "worker" });
		putAgent(store, runId, { id: "agt_a", handle: "worker-a", role: "worker" });

		const feed = new PersonalizedFeedQueue({ runId, store, maxQueuePerAgent: 4 });
		const posts = Array.from({ length: 6 }, (_, i) =>
			board.publish({
				runId,
				authorAgentId: "agt_a",
				authorHandle: "worker-a",
				channel: "swarm",
				visibility: "global",
				kind: "update",
				topic: `t${i}`,
				body: `body ${i}`,
			}),
		);

		feed.enqueue("agt_me", { postId: posts[0]!.id, seq: 1, relevanceScore: 0.7, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 1 });
		feed.enqueue("agt_me", { postId: posts[1]!.id, seq: 2, relevanceScore: 1.9, urgency: "urgent", reason: "jev_urgent", enqueuedAtMs: 2 });
		feed.enqueue("agt_me", { postId: posts[2]!.id, seq: 3, relevanceScore: 1.1, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 3 });
		feed.enqueue("agt_me", { postId: posts[3]!.id, seq: 4, relevanceScore: 1.4, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 4 });
		feed.enqueue("agt_me", { postId: posts[4]!.id, seq: 5, relevanceScore: 1.3, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 5 });

		// Cap=4 evicted lowest relevance (posts[0] at 0.7).
		expect(feed.peekStatus("agt_me").topEntries.map((e) => e.postId)).toEqual([
			posts[1]!.id,
			posts[3]!.id,
			posts[4]!.id,
			posts[2]!.id,
		]);

		// Marking posts[3] outdated prunes it automatically.
		board.edit({ postId: posts[3]!.id, authorAgentId: "agt_a", outdated: true, outdatedReason: "superseded" });
		expect(feed.peekStatus("agt_me").topEntries.map((e) => e.postId)).toEqual([
			posts[1]!.id,
			posts[4]!.id,
			posts[2]!.id,
		]);

		// markSeen removes posts[4] from queue (e.g., agent visited it directly).
		feed.markSeen("agt_me", [posts[4]!.id]);
		expect(feed.peekStatus("agt_me").topEntries.map((e) => e.postId)).toEqual([posts[1]!.id, posts[2]!.id]);
	});

	it("scores file-path & task-brief overlap cleanly in heuristic fallback and exposes board_feed only when enabled", async () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const reddit = new SwarmRedditService(bus);
		const runId = "run-feed-tool";

		putAgent(store, runId, { id: "agt_client", handle: "worker-client", role: "worker", subtreeId: "sub_net" });
		putAgent(store, runId, { id: "agt_other", handle: "worker-other", role: "worker", subtreeId: "sub_pack" });

		const relevantPost = reddit.board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-other",
			channel: "swarm",
			visibility: "global",
			kind: "blocker",
			topic: "client",
			body: "dulwich/client.py needs _remote_error_from_stderr and protocol capability parsing",
		});
		const irrelevantPost = reddit.board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-other",
			channel: "swarm",
			visibility: "global",
			kind: "update",
			topic: "contrib",
			body: "Updated docs/conf.py sphinx theme footer year",
		});

		const profile = {
			agentId: "agt_client",
			handle: "worker-client",
			role: "worker",
			subtreeId: "sub_net",
			taskBrief: "Implement git transport and HTTP/SSH protocol handling in dulwich/client.py",
			ownedPaths: ["dulwich/client.py"],
			recentFiles: ["dulwich/protocol.py"],
		};

		const relScore = scorePostHeuristicFallback(relevantPost, profile);
		const irrScore = scorePostHeuristicFallback(irrelevantPost, profile);
		expect(relScore).toBeGreaterThanOrEqual(1.4);
		expect(irrScore).toBeLessThan(0.5);

		// Without feedProvider (Arm A / Arm B), board_feed is NOT in tool menu.
		const plainTools = swarmRedditTools(reddit, { boardMode: "read-write", dmsMode: "none" });
		expect(plainTools.some((t) => t.name === "board_feed")).toBe(false);

		// With feedProvider (Arm C), board_feed IS exposed and pops items cleanly.
		const feed = new PersonalizedFeedQueue({ runId, store });
		feed.enqueue("agt_client", {
			postId: relevantPost.id,
			seq: relevantPost.seq ?? 1,
			relevanceScore: relScore,
			urgency: "urgent",
			reason: "heuristic_urgent",
			enqueuedAtMs: Date.now(),
		});

		const feedTools = swarmRedditTools(reddit, { boardMode: "read-write", dmsMode: "none", feedProvider: feed });
		const tool = feedTools.find((t) => t.name === "board_feed") ?? feedTool(feed);
		const res1 = await tool.execute({ limit: 5 }, { runId, agentId: "agt_client", role: "worker", signal: new AbortController().signal });
		expect(res1.isError).not.toBe(true);
		expect((res1.data as Record<string, unknown>).returnedPostIds).toEqual([relevantPost.id]);
		expect((res1.data as Record<string, unknown>).poppedCount).toBe(1);

		const res2 = await tool.execute({ limit: 5 }, { runId, agentId: "agt_client", role: "worker", signal: new AbortController().signal });
		expect((res2.data as Record<string, unknown>).emptyResult).toBe(true);
		expect((res2.data as Record<string, unknown>).poppedCount).toBe(0);
	});

	it("does not over-match broad directory ownedPaths, does not count evicted posts as arrivals, and preserves atomic seen state on requeueUpdated", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-feed-fixes";

		putAgent(store, runId, { id: "agt_a", handle: "worker-a", role: "worker" });
		putAgent(store, runId, { id: "agt_b", handle: "worker-b", role: "worker" });

		// 1. Broad directory `dulwich/` should NOT match every post mentioning "dulwich" for +0.95.
		const genericDulwichPost = board.publish({
			runId,
			authorAgentId: "agt_a",
			authorHandle: "worker-a",
			channel: "swarm",
			visibility: "global",
			kind: "update",
			topic: "status",
			body: "Finished dulwich benchmark setup notes",
		});
		const broadScore = scorePostHeuristicFallback(genericDulwichPost, {
			agentId: "agt_b",
			handle: "worker-b",
			role: "worker",
			taskBrief: "Implement swift backend",
			ownedPaths: ["dulwich/"],
			recentFiles: [],
		});
		expect(broadScore).toBeLessThan(0.5);

		// 2. Immediately evicted low-priority entry MUST return false and NOT increment arrival counters!
		const feed = new PersonalizedFeedQueue({ runId, store, maxQueuePerAgent: 4 });
		const posts = Array.from({ length: 5 }, (_, i) =>
			board.publish({
				runId,
				authorAgentId: "agt_a",
				authorHandle: "worker-a",
				channel: "swarm",
				visibility: "global",
				kind: "update",
				topic: `t${i}`,
				body: `body ${i}`,
			}),
		);
		for (let i = 0; i < 4; i++) {
			expect(
				feed.enqueue("agt_b", { postId: posts[i]!.id, seq: i + 1, relevanceScore: 1.5, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 100 + i }),
			).toBe(true);
		}
		feed.recordNotify("agt_b", { now: 200 });
		expect(feed.getState("agt_b").unreadArrivalsSinceLastNotify).toBe(0);

		// 5th post has lower relevance (0.7 < 1.5) -> immediately evicted -> returns false & arrival counter stays 0!
		expect(
			feed.enqueue("agt_b", { postId: posts[4]!.id, seq: 5, relevanceScore: 0.7, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 210 }),
		).toBe(false);
		expect(feed.getState("agt_b").unreadArrivalsSinceLastNotify).toBe(0);

		// 3. Atomic requeueUpdated: if post was read AFTER editTs, does not overwrite; if evicted, rolls back seenPostIds!
		feed.markSeen("agt_b", [posts[4]!.id], 500);
		expect(
			feed.requeueUpdated(
				"agt_b",
				{ postId: posts[4]!.id, seq: 5, relevanceScore: 1.9, urgency: "urgent", reason: "jev_urgent", enqueuedAtMs: 400, updatedTag: "edited" },
				{ ifSeenBeforeMs: 450 },
			),
		).toBe(false);
		expect(feed.hasSeen("agt_b", posts[4]!.id)).toBe(true);

		// Even when ifSeenBeforeMs > 500, if entry gets immediately evicted (score 0.7 < 1.5), seenPostIds rolls back cleanly!
		expect(
			feed.requeueUpdated(
				"agt_b",
				{ postId: posts[4]!.id, seq: 5, relevanceScore: 0.7, urgency: "normal", reason: "jev_relevant", enqueuedAtMs: 600, updatedTag: "edited" },
				{ ifSeenBeforeMs: 600 },
			),
		).toBe(false);
		expect(feed.hasSeen("agt_b", posts[4]!.id)).toBe(true);
	});
});
