import { describe, expect, it } from "vitest";
import { type AgentRecord, EventBus, MemoryStore, Redactor } from "@one-piece/core";
import { BoardNotificationLedger, SwarmBoardService } from "../src/index.ts";

function putAgent(
	store: MemoryStore,
	runId: string,
	agent: { id: string; handle: string; role: AgentRecord["role"]; parentAgentId?: string; subtreeId?: string; boardChannel?: string },
): void {
	const now = Date.now();
	const rec: AgentRecord = {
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
	};
	store.put("agents", rec);
}

describe("BoardNotificationLedger (HF msgboard-style cursor & priority engine)", () => {
	it("prioritizes @mentions > participated-thread replies > #swarm high-signal kinds > #swarm standard > #team", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-prio";

		putAgent(store, runId, { id: "agt_me", handle: "worker-me", role: "worker", subtreeId: "sub_a", boardChannel: "team-sub_a" });
		putAgent(store, runId, { id: "agt_sib", handle: "worker-sib", role: "worker", subtreeId: "sub_a", boardChannel: "team-sub_a" });
		putAgent(store, runId, { id: "agt_other", handle: "worker-other", role: "worker", subtreeId: "sub_b", boardChannel: "team-sub_b" });
		putAgent(store, runId, { id: "agt_plan", handle: "planner-1", role: "planner", subtreeId: "root", boardChannel: "swarm" });

		const ledger = new BoardNotificationLedger({ runId, store });
		// Author a thread root so agt_me automatically follows its thread
		const rootPost = board.publish({
			runId,
			authorAgentId: "agt_me",
			authorHandle: "worker-me",
			channel: "team-sub_a",
			subtreeId: "sub_a",
			topic: "refs",
			body: "Starting ref peeling",
		});
		ledger.recordPost(rootPost);

		// Post from another subtree (must be invisible to agt_me!)
		const hiddenOtherTeam = board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-other",
			channel: "team-sub_b",
			subtreeId: "sub_b",
			visibility: "subtree",
			topic: "pack",
			body: "Other subtree private update",
		});
		ledger.recordPost(hiddenOtherTeam);

		// P4: sibling team update
		const pTeam = board.publish({
			runId,
			authorAgentId: "agt_sib",
			authorHandle: "worker-sib",
			channel: "team-sub_a",
			subtreeId: "sub_a",
			visibility: "subtree",
			topic: "refs",
			kind: "update",
			body: "Sibling team update",
		});
		ledger.recordPost(pTeam);

		// P3 standard: #swarm update
		const pSwarmStd = board.publish({
			runId,
			authorAgentId: "agt_plan",
			authorHandle: "planner-1",
			channel: "swarm",
			visibility: "global",
			topic: "status",
			kind: "update",
			body: "Routine global status",
		});
		ledger.recordPost(pSwarmStd);

		// P3 high-signal: #swarm discovery
		const pSwarmDisc = board.publish({
			runId,
			authorAgentId: "agt_plan",
			authorHandle: "planner-1",
			channel: "swarm",
			visibility: "global",
			topic: "contract",
			kind: "discovery",
			body: "Shared ObjectStore contract finalized",
		});
		ledger.recordPost(pSwarmDisc);

		// P2: reply to agt_me's participated thread
		const pReply = board.publish({
			runId,
			authorAgentId: "agt_sib",
			authorHandle: "worker-sib",
			topic: "",
			replyToId: rootPost.id,
			body: "Confirmed refs/heads peeling",
		});
		ledger.recordPost(pReply);

		// P1: explicit @mention from another subtree (must still be visible!)
		const pMention = board.publish({
			runId,
			authorAgentId: "agt_other",
			authorHandle: "worker-other",
			channel: "team-sub_b",
			subtreeId: "sub_b",
			visibility: "subtree",
			kind: "blocker",
			topic: "pack",
			body: "@worker-me Pack index v2 offset table must be big-endian",
		});
		ledger.recordPost(pMention);

		// Outdated post must be excluded
		const pOutdated = board.publish({
			runId,
			authorAgentId: "agt_plan",
			authorHandle: "planner-1",
			channel: "swarm",
			visibility: "global",
			topic: "old",
			kind: "blocker",
			body: "Already debunked claim",
		});
		board.edit({ postId: pOutdated.id, authorAgentId: "agt_plan", isPlannerOrOs: true, outdated: true, outdatedReason: "superseded" });

		const delta = ledger.collectDelta("agt_me");
		expect(delta).toBeDefined();
		expect(delta!.postIds).toEqual([pMention.id, pReply.id, pSwarmDisc.id, pSwarmStd.id, pTeam.id]);
		expect(delta!.postIds).not.toContain(rootPost.id);
		expect(delta!.postIds).not.toContain(hiddenOtherTeam.id);
		expect(delta!.postIds).not.toContain(pOutdated.id);
		expect(delta!.text).toContain("@mention");
		expect(delta!.text).toContain("thread reply");
		expect(delta!.text).toContain("discovery");
		expect(delta!.bytes).toBeLessThanOrEqual(2_400);

		ledger.commitDelivered("agt_me", delta!);
		// Subsequent check must produce 0 empty pushes
		expect(ledger.hasUnread("agt_me")).toBe(false);
		expect(ledger.collectDelta("agt_me")).toBeUndefined();
	});

	it("advances contiguous watermark without silently dropping intermediate lower-priority posts on overflow", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-overflow";

		putAgent(store, runId, { id: "agt_w", handle: "worker-1", role: "worker", subtreeId: "sub_a" });
		putAgent(store, runId, { id: "agt_p", handle: "planner-1", role: "planner", subtreeId: "root" });

		const ledger = new BoardNotificationLedger({ runId, store });
		const p1 = board.publish({ runId, authorAgentId: "agt_p", channel: "team-sub_a", subtreeId: "sub_a", visibility: "subtree", topic: "t1", kind: "update", body: "Team update seq 1" });
		const p2 = board.publish({ runId, authorAgentId: "agt_p", channel: "team-sub_a", subtreeId: "sub_a", visibility: "subtree", topic: "t2", kind: "update", body: "Team update seq 2" });
		const p3 = board.publish({ runId, authorAgentId: "agt_p", channel: "team-sub_a", subtreeId: "sub_a", visibility: "subtree", topic: "t3", kind: "update", body: "Team update seq 3" });
		const p4 = board.publish({ runId, authorAgentId: "agt_p", channel: "swarm", visibility: "global", topic: "urgent", kind: "blocker", body: "@worker-1 urgent blocker seq 4" });
		for (const p of [p1, p2, p3, p4]) ledger.recordPost(p);

		// Cap at 2 items: P1 (p4, seq=4) + P4 (p1, seq=1) get packed; p2 (seq=2) and p3 (seq=3) overflow!
		const batch1 = ledger.collectDelta("agt_w", { maxItems: 2, maxBytes: 2_400 });
		expect(batch1).toBeDefined();
		expect(batch1!.postIds).toEqual([p4.id, p1.id]);
		expect(batch1!.droppedOverflowCount).toBe(2);
		// Contiguous cursor MUST stop at seq=1 (NOT jump to seq=4!), so p2 & p3 are NOT dropped!
		expect(batch1!.toCursor).toBe(p1.seq);
		expect(batch1!.text).toContain("board_search(after=0)");
		ledger.commitDelivered("agt_w", batch1!);

		// Second batch MUST deliver p2 and p3 without re-delivering p4 or p1
		const batch2 = ledger.collectDelta("agt_w", { maxItems: 2, maxBytes: 2_400 });
		expect(batch2).toBeDefined();
		expect(batch2!.postIds).toEqual([p2.id, p3.id]);
		expect(batch2!.droppedOverflowCount).toBe(0);
		expect(batch2!.toCursor).toBe(p4.seq);
		ledger.commitDelivered("agt_w", batch2!);

		expect(ledger.collectDelta("agt_w")).toBeUndefined();
	});

	it("grants planners visibility into direct child #team-* channels and preserves pre-init @mentions", () => {
		const store = new MemoryStore();
		const bus = new EventBus(store, new Redactor());
		const board = new SwarmBoardService(bus);
		const runId = "run-planner-vis";

		putAgent(store, runId, { id: "agt_root", handle: "root-planner", role: "planner", subtreeId: "root", boardChannel: "swarm" });
		putAgent(store, runId, { id: "agt_child", handle: "child-1", role: "worker", parentAgentId: "agt_root", subtreeId: "sub_child", boardChannel: "team-sub_child" });
		putAgent(store, runId, { id: "agt_new", handle: "new-worker", role: "worker", parentAgentId: "agt_root", subtreeId: "sub_new", boardChannel: "team-sub_new" });

		const ledger = new BoardNotificationLedger({ runId, store });
		const preSpawnNoise = board.publish({ runId, authorAgentId: "agt_child", channel: "swarm", visibility: "global", topic: "old", body: "Pre-spawn chatter" });
		const preSpawnMention = board.publish({ runId, authorAgentId: "agt_root", channel: "swarm", visibility: "global", topic: "task", body: "@new-worker check this contract first" });
		ledger.recordPost(preSpawnNoise);
		ledger.recordPost(preSpawnMention);

		// Initializing agt_new at currentCursor hides preSpawnNoise, but MUST preserve preSpawnMention!
		ledger.initAgentCursor("agt_new");
		const newWorkerDelta = ledger.collectDelta("agt_new");
		expect(newWorkerDelta?.postIds).toEqual([preSpawnMention.id]);

		// Child posts on its own #team-sub_child channel: root planner must see it!
		ledger.initAgentCursor("agt_root");
		const childUpdate = board.publish({
			runId,
			authorAgentId: "agt_child",
			channel: "team-sub_child",
			subtreeId: "sub_child",
			visibility: "subtree",
			topic: "progress",
			body: "Child subtree verified parser tests",
		});
		ledger.recordPost(childUpdate);

		const rootDelta = ledger.collectDelta("agt_root");
		expect(rootDelta?.postIds).toEqual([childUpdate.id]);

		// markSeen deduplicates explicitly read posts
		ledger.markSeen("agt_root", [childUpdate.id]);
		expect(ledger.collectDelta("agt_root")).toBeUndefined();
	});
});
