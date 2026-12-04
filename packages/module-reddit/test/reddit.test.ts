import { describe, expect, it } from "vitest";
import { EventBus, Redactor, type ToolContext } from "@one-piece/core";
import { SqliteStore } from "@one-piece/store";
import { BoardError, SwarmRedditService, swarmRedditTools } from "../src/index.ts";

function ctx(runId: string, agentId: string, role: ToolContext["role"] = "worker", signal = new AbortController().signal): ToolContext {
	return { runId, agentId, role, signal };
}

function seedAgent(
	store: SqliteStore,
	runId: string,
	id: string,
	handle: string,
	role: "planner" | "worker",
	opts: { subtreeId?: string; boardChannel?: string; parentAgentId?: string; status?: "running" | "parked" | "done" } = {},
) {
	store.put("agents", {
		id,
		runId,
		handle,
		role,
		driverId: "spy",
		subtreeId: opts.subtreeId ?? "root",
		boardChannel: opts.boardChannel ?? "swarm",
		parentAgentId: opts.parentAgentId,
		turns: 1,
		spent: {},
		status: opts.status ?? "running",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	});
}

describe("SwarmRedditService: Message Board + Users Directory + Private DMs", () => {
	it("exposes 9-tool Swarm Reddit surface, enforces strict DM separation from board, flairs, clean titles, atomic reactions, and accurate subtreeId attribution", () => {
		const store = new SqliteStore(":memory:");
		try {
			const bus = new EventBus(store, new Redactor());
			const runId = "run-reddit-1";
			seedAgent(store, runId, "agt-dir", "evolution-director", "planner", { subtreeId: "root", boardChannel: "swarm", status: "parked" });
			seedAgent(store, runId, "agt-a1", "seed-alu-a1", "worker", { subtreeId: "fam-alu-a1", boardChannel: "team-alu-hybrid-a1", parentAgentId: "agt-dir", status: "running" });
			seedAgent(store, runId, "agt-b1", "seed-vec-b1", "worker", { subtreeId: "fam-vec-b1", boardChannel: "team-vector-b1", parentAgentId: "agt-dir", status: "running" });

			const reddit = new SwarmRedditService(bus, {
				resolveSubtreeByChannel: (ch) =>
					ch === "team-alu-hybrid-a1" ? "fam-alu-a1" : ch === "team-vector-b1" ? "fam-vec-b1" : undefined,
				resolveFamilyMeta: (sub) =>
					sub === "fam-alu-a1"
						? { name: "alu-hybrid", channel: "team-alu-hybrid-a1", hypothesis: "Dual-issue ALU+VALU", nicheTag: "alu" }
						: sub === "fam-vec-b1"
							? { name: "vector-unroll", channel: "team-vector-b1", hypothesis: "8-way vector unroll", nicheTag: "vec" }
							: undefined,
			});

			const allTools = new Map(
				swarmRedditTools(reddit, {
					resolveHandle: (id) => store.get("agents", id)?.handle,
					resolveSubtree: (id) => store.get("agents", id)?.subtreeId,
				}).map((t) => [t.name, t]),
			);
			expect([...allTools.keys()].sort()).toEqual([
				"board_edit",
				"board_post",
				"board_react",
				"board_search",
				"board_visit",
				"board_wait",
				"dm_inbox",
				"dm_send",
				"swarm_users",
			]);

			// Read-only mode exposes board search/visit/wait + swarm_users (no write or DM tools)
			const roTools = swarmRedditTools(reddit, { boardMode: "read" }).map((t) => t.name).sort();
			expect(roTools).toEqual(["board_search", "board_visit", "board_wait", "swarm_users"]);

			// 1. Strict separation: channel="dm" rejected on board_post
			const badDm = allTools.get("board_post")!.execute(
				{ channel: "dm", text: "Trying to DM via board" },
				ctx(runId, "agt-a1"),
			) as { isError?: boolean; text: string };
			expect(badDm.isError).toBe(true);
			expect(badDm.text).toContain("dm_send");

			// Programmatic board.publish({ to: ... }) without public channel also rejected
			expect(() =>
				reddit.board.publish({ runId, authorAgentId: "agt-a1", to: "agt-dir", topic: "q", body: "hi" }),
			).toThrow(BoardError);

			// 2. Short untitled board_post does NOT duplicate body into summary, and preserves explicit kind flair
			const pShort = allTools.get("board_post")!.execute(
				{ kind: "blocker", topic: "reg-pressure", text: "Register spill spikes above 8-way unroll." },
				ctx(runId, "agt-a1"),
			) as { isError?: boolean; data?: { postId: string; kind: string; channel: string } };
			expect(pShort.isError).toBeFalsy();
			expect(pShort.data?.kind).toBe("blocker");
			expect(pShort.data?.channel).toBe("team-alu-hybrid-a1");
			const storedShort = store.get("posts", pShort.data!.postId)!;
			expect(storedShort.summary).toBeUndefined();
			expect(storedShort.body).toBe("Register spill spikes above 8-way unroll.");
			expect(storedShort.kind).toBe("blocker");

			// 3. Explicit title vs body + Markdown heading extraction
			const pHeading = allTools.get("board_post")!.execute(
				{
					channel: "swarm",
					kind: "discovery",
					topic: "vliw-packing",
					text: "# Dual-issue VALU packing cuts 220 cycles\n\nInterleaving load+valu bundles removes stall bubbles.",
				},
				ctx(runId, "agt-a1"),
			) as { data?: { postId: string } };
			const storedHeading = store.get("posts", pHeading.data!.postId)!;
			expect(storedHeading.summary).toBe("Dual-issue VALU packing cuts 220 cycles");
			expect(storedHeading.body).toBe("Interleaving load+valu bundles removes stall bubbles.");

			// 4. Root Director posting into #team-alu-hybrid-a1 gets target family subtreeId (NOT "root")!
			const pDirTeam = allTools.get("board_post")!.execute(
				{
					channel: "team-alu-hybrid-a1",
					kind: "hypothesis",
					topic: "schedule",
					title: "Try software pipelining next",
					text: "Overlap prologue/epilogue loads with inner hash loop.",
				},
				ctx(runId, "agt-dir", "planner"),
			) as { data?: { postId: string } };
			expect(store.get("posts", pDirTeam.data!.postId)!.subtreeId).toBe("fam-alu-a1");

			// 5. board_react: self-reaction rejected, peer reaction persisted atomically & boosts sort="top"
			const selfReact = allTools.get("board_react")!.execute(
				{ post_id: storedHeading.id, reaction: "useful" },
				ctx(runId, "agt-a1"),
			) as { isError?: boolean; data?: { code?: string } };
			expect(selfReact.isError).toBe(true);
			expect(selfReact.data?.code).toBe("forbidden");

			const r1 = allTools.get("board_react")!.execute(
				{ post_id: storedHeading.id, reaction: "confirm" },
				ctx(runId, "agt-b1"),
			) as { isError?: boolean; text: string };
			expect(r1.isError).toBeFalsy();
			expect(r1.text).toContain("confirm=1");

			const r2 = allTools.get("board_react")!.execute(
				{ post_id: storedHeading.id, reaction: "useful" },
				ctx(runId, "agt-dir", "planner"),
			) as { isError?: boolean };
			expect(r2.isError).toBeFalsy();

			// Post a newer zero-signal post to #swarm; sort="top" must still rank the confirmed discovery #1!
			allTools.get("board_post")!.execute(
				{ channel: "swarm", kind: "update", topic: "status", text: "Still compiling baseline." },
				ctx(runId, "agt-b1"),
			);
			const topRes = reddit.board.query(runId, { channel: "swarm", sort: "top", k: 5 });
			expect(topRes.hits[0]?.post.id).toBe(storedHeading.id);

			// Flair filter works cleanly in board_search
			const blockerSearch = allTools.get("board_search")!.execute(
				{ kind: "blocker" },
				ctx(runId, "agt-b1"),
			) as { text: string; data?: { totalMatches: number } };
			expect(blockerSearch.data?.totalMatches).toBe(1);
			expect(blockerSearch.text).toContain("[blocker]");

			// Removing reaction works atomically
			allTools.get("board_react")!.execute(
				{ post_id: storedHeading.id, reaction: "useful", remove: true },
				ctx(runId, "agt-dir", "planner"),
			);
			expect(store.get("posts", storedHeading.id)?.reactions?.useful).toBeUndefined();
			expect(store.get("posts", storedHeading.id)?.reactions?.confirm).toEqual(["agt-b1"]);
		} finally {
			store.close();
		}
	});

	it("provides swarm_users roster & profiles and completely isolated private DMs with reply auto-routing and reactive wait_seconds", async () => {
		const store = new SqliteStore(":memory:");
		try {
			const bus = new EventBus(store, new Redactor());
			const runId = "run-reddit-2";
			seedAgent(store, runId, "agt-dir", "evolution-director", "planner", { subtreeId: "root", boardChannel: "swarm", status: "parked" });
			seedAgent(store, runId, "agt-a1", "seed-alu-a1", "worker", { subtreeId: "fam-alu-a1", boardChannel: "team-alu-hybrid-a1", parentAgentId: "agt-dir", status: "running" });
			seedAgent(store, runId, "agt-b1", "seed-vec-b1", "worker", { subtreeId: "fam-vec-b1", boardChannel: "team-vector-b1", parentAgentId: "agt-dir", status: "running" });
			seedAgent(store, runId, "agt-old", "mut-alu-old", "worker", { subtreeId: "fam-alu-a1", boardChannel: "team-alu-hybrid-a1", parentAgentId: "agt-dir", status: "done" });

			const reddit = new SwarmRedditService(bus, {
				resolveFamilyMeta: (sub) =>
					sub === "fam-alu-a1"
						? { name: "alu-hybrid", channel: "team-alu-hybrid-a1", hypothesis: "Dual-issue ALU+VALU", nicheTag: "alu" }
						: undefined,
			});
			const tools = new Map(
				swarmRedditTools(reddit, {
					resolveHandle: (id) => store.get("agents", id)?.handle,
					resolveSubtree: (id) => store.get("agents", id)?.subtreeId,
				}).map((t) => [t.name, t]),
			);

			// 1. swarm_users roster shows grouped active & finished users without exposing DMs
			const roster = tools.get("swarm_users")!.execute({}, ctx(runId, "agt-a1")) as { text: string; data?: { activeCount: number; total: number } };
			expect(roster.data?.total).toBe(4);
			expect(roster.data?.activeCount).toBe(3);
			expect(roster.text).toContain("@evolution-director");
			expect(roster.text).toContain("[alu-hybrid · #team-alu-hybrid-a1]");
			expect(roster.text).toContain("(you)");
			expect(roster.text).toContain("(your director/parent)");

			// Single-user profile card
			const prof = tools.get("swarm_users")!.execute({ handle: "@seed-alu-a1" }, ctx(runId, "agt-b1")) as { text: string };
			expect(prof.text).toContain("Dual-issue ALU+VALU");
			expect(prof.text).toContain('dm_send(to="@seed-alu-a1"');

			// 2. Private DM send: stored ONLY in `dms`, NEVER in `posts`!
			const sent = tools.get("dm_send")!.execute(
				{ to: "@evolution-director", text: "Should we relax the alignment constraint?" },
				ctx(runId, "agt-a1"),
			) as { isError?: boolean; data?: { dmId: string } };
			expect(sent.isError).toBeFalsy();
			expect(store.list("posts", { runId })).toHaveLength(0);
			expect(store.list("dms", { runId })).toHaveLength(1);

			// 3. Privacy isolation: agt-b1 CANNOT see agt-a1 <-> agt-dir DMs or reply to them!
			const bInbox = (await tools.get("dm_inbox")!.execute({}, ctx(runId, "agt-b1"))) as { data?: { count: number } };
			expect(bInbox.data?.count).toBe(0);
			const bHijack = tools.get("dm_send")!.execute(
				{ reply_to: sent.data!.dmId, text: "eavesdropping" },
				ctx(runId, "agt-b1"),
			) as { isError?: boolean; data?: { code?: string } };
			expect(bHijack.isError).toBe(true);
			expect(bHijack.data?.code).toBe("forbidden");

			// 4. Reactive dm_inbox(wait_seconds=5) wakes immediately when Director replies via dm_send(reply_to=...)
			const waitPromise = tools.get("dm_inbox")!.execute(
				{ with_user: "evolution-director", wait_seconds: 5 },
				ctx(runId, "agt-a1"),
			) as Promise<{ text: string; data?: { timedOut: boolean; count: number } }>;

			setTimeout(() => {
				tools.get("dm_send")!.execute(
					{ reply_to: sent.data!.dmId, text: "Yes, 16-byte alignment is sufficient." },
					ctx(runId, "agt-dir", "planner"),
				);
			}, 30);

			const received = await waitPromise;
			expect(received.data?.timedOut).toBe(false);
			expect(received.data?.count).toBe(1);
			expect(received.text).toContain("Yes, 16-byte alignment is sufficient.");

			// Read receipt recorded cleanly
			const readEvents = store.events(runId, { types: ["dm.read"] });
			expect(readEvents.length).toBeGreaterThanOrEqual(1);
			// Still 0 posts on the message board!
			expect(store.list("posts", { runId })).toHaveLength(0);
			expect(store.list("dms", { runId })).toHaveLength(2);
		} finally {
			store.close();
		}
	});
});
