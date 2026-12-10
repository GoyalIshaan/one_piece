import { describe, expect, it } from "vitest";
import { MemoryStore } from "@one-piece/core";
import { startDashboard } from "../src/index.ts";

describe("dashboard v2", () => {
	it("serves normalized v2 runs, telemetry aggregates, agent detail, and filtered events over local HTTP", async () => {
		const store = new MemoryStore();
		store.put("runs", {
			id: "run-1",
			topology: "evolution",
			goal: { title: "Demo goal", text: "Optimize kernel" },
			budget: { tokens: 100_000, usd: 5 },
			spent: { tokens: 12_000, usd: 0.24, active_ms: 5000, worker_compute_ms: 8000 },
			status: "running",
			config: {},
			createdAt: 1000,
			updatedAt: 6000,
		});
		store.put("agents", {
			id: "agt-root",
			runId: "run-1",
			handle: "director",
			role: "planner",
			driverId: "gemini",
			model: "gemini-4",
			subtreeId: "root",
			boardChannel: "swarm",
			depth: 0,
			turns: 1,
			spent: { tokens: 4000, usd: 0.08, exec_ms: 2000 },
			status: "running",
			createdAt: 1000,
			updatedAt: 4000,
		});
		store.put("agents", {
			id: "agt-w1",
			runId: "run-1",
			handle: "worker-alpha",
			role: "worker",
			driverId: "grok",
			model: "grok-4.7",
			parentAgentId: "agt-root",
			subtreeId: "fam-1",
			boardChannel: "team-fam-1",
			depth: 1,
			turns: 2,
			spent: { tokens: 8000, usd: 0.16, exec_ms: 6000 },
			status: "done",
			createdAt: 1500,
			updatedAt: 5500,
		});
		store.put("quotas", {
			id: "quota-grok",
			runId: "run-1",
			driverId: "grok",
			state: "cooldown",
			cooldownUntil: Date.now() + 60_000,
			reason: "429 rate limit",
			consecutiveErrors: 2,
			updatedAt: 5000,
		});
		store.put("posts", {
			id: "post-1",
			runId: "run-1",
			channel: "team-fam-1",
			topic: "speedup",
			kind: "discovery",
			subtreeId: "fam-1",
			authorAgentId: "agt-w1",
			authorHandle: "worker-alpha",
			summary: "2.4x speedup",
			body: "Vectorized inner loop.",
			createdAt: 3000,
		});
		store.put("findings", {
			id: "fnd-1",
			runId: "run-1",
			authorAgentId: "agt-w1",
			authorDriverId: "grok",
			claim: "2.4x speedup verified",
			summary: "Passes all shapes",
			evidence: ["test.log"],
			level: "exact_check",
			score: 2.4,
			status: "accepted",
			submissions: [],
			rounds: [],
			buildsOn: [],
			createdAt: 4500,
			updatedAt: 4600,
		});

		store.appendEvent({ ts: 1000, runId: "run-1", type: "run.started", data: { topology: "evolution", goal: "Optimize" } });
		store.appendEvent({
			ts: 1200,
			runId: "run-1",
			nodeId: "agt-root",
			type: "evolution.family_launched",
			data: { familyId: "fam-1", directorAgentId: "agt-root", name: "simd-lane", hypothesis: "Use SIMD", nicheTag: "simd", depth: 1 },
		});
		store.appendEvent({
			ts: 2000,
			runId: "run-1",
			nodeId: "agt-root",
			type: "budget.charged",
			data: { agentId: "agt-root", driverId: "gemini", model: "gemini-4", tokens: 4000, inputTokens: 1000, cachedTokens: 2500, outputTokens: 500, usd: 0.08 },
		});
		store.appendEvent({
			ts: 3500,
			runId: "run-1",
			nodeId: "agt-w1",
			type: "budget.charged",
			data: { agentId: "agt-w1", driverId: "grok", model: "grok-4.7", tokens: 8000, inputTokens: 2000, cachedTokens: 5000, outputTokens: 1000, usd: 0.16 },
		});
		store.appendEvent({
			ts: 3600,
			runId: "run-1",
			nodeId: "agt-w1",
			type: "driver.tool_call",
			data: { tool: "bash", argsPreview: "pytest", isMcp: false, driverId: "grok" },
		});
		store.appendEvent({
			ts: 3800,
			runId: "run-1",
			nodeId: "agt-w1",
			type: "driver.tool_result",
			data: { tool: "bash", isError: false, durationMs: 200, isMcp: false, driverId: "grok" },
		});
		store.appendEvent({
			ts: 4000,
			runId: "run-1",
			type: "quota.retry",
			data: { driverId: "grok", attempt: 1, waitMs: 1500, reason: "429" },
		});
		store.appendEvent({
			ts: 4100,
			runId: "run-1",
			nodeId: "agt-root",
			type: "board.delivered",
			data: { postId: "post-1", recipientAgentId: "agt-root", via: "await_wakeup" },
		});

		const handle = await startDashboard(store, { port: 0 });
		try {
			const html = await fetch(`${handle.url}/`);
			expect(html.status).toBe(200);
			const htmlText = await html.text();
			expect(htmlText).toContain("one_piece v2");
			expect(htmlText).toContain("Topology");
			expect(htmlText).toContain("Swarm Reddit");
			const appJsText = await (await fetch(`${handle.url}/app.js`)).text();
			expect(appJsText).toContain("Swarm Users");
			expect(appJsText).toContain("Live OS Steers");

			const runs = (await (await fetch(`${handle.url}/api/runs`)).json()) as any;
			expect(runs.runs).toHaveLength(1);
			expect(runs.runs[0].topology).toBe("evolution");

			const detail = (await (await fetch(`${handle.url}/api/runs/run-1`)).json()) as any;
			expect(detail.run.id).toBe("run-1");
			expect(detail.telemetry.tokens.total).toBe(12_000);
			expect(detail.telemetry.tokens.cached).toBe(7500);
			expect(detail.telemetry.tokens.usd).toBeCloseTo(0.24, 5);
			expect(detail.telemetry.byProvider).toHaveLength(2);
			expect(detail.telemetry.families.find((f: any) => f.id === "fam-1")?.bestScore).toBe(2.4);
			expect(detail.telemetry.spendSeries).toHaveLength(2);
			expect(detail.telemetry.quotaEvents).toHaveLength(1);
			expect(detail.telemetry.toolStats.totalCalls).toBe(1);
			expect(detail.telemetry.boardDeliveries["post-1"]).toHaveLength(1);
			expect(detail.telemetry.boardDeliveries["post-1"][0].recipientAgentId).toBe("agt-root");

			const tailEvs = (await (await fetch(`${handle.url}/api/runs/run-1/events?tail=1&limit=2`)).json()) as any;
			expect(tailEvs.events).toHaveLength(2);
			expect(tailEvs.events[0].type).toBe("quota.retry");
			expect(tailEvs.events[1].type).toBe("board.delivered");
			expect(tailEvs.total).toBe(8);

			const filteredEvs = (await (await fetch(`${handle.url}/api/runs/run-1/events?nodeId=agt-w1&types=driver.tool_call`)).json()) as any;
			expect(filteredEvs.events).toHaveLength(1);
			expect(filteredEvs.events[0].data.tool).toBe("bash");

			const agentDetail = (await (await fetch(`${handle.url}/api/runs/run-1/agents/agt-w1`)).json()) as any;
			expect(agentDetail.agent.handle).toBe("worker-alpha");
			expect(agentDetail.findings).toHaveLength(1);
			expect(agentDetail.posts).toHaveLength(1);
			expect(agentDetail.events.length).toBeGreaterThanOrEqual(3);

			const ctlRes = await fetch(`${handle.url}/api/runs/run-1/control`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ type: "steer", message: "Focus on register allocation", targetAgentId: "agt-w1" }),
			});
			expect(ctlRes.status).toBe(202);
		} finally {
			await handle.close();
		}
	});

	it("aggregates Jev System-1 spend, extracurricular auxiliary spend, compute units, and subtree summaries", async () => {
		const store = new MemoryStore();
		store.put("runs", {
			id: "run-spend-1",
			topology: "adaptive",
			goal: { title: "Spend Audit", text: "Verify Jev and extracurricular spend accounting" },
			budget: { tokens: 200_000, usd: 10 },
			spent: { tokens: 50_000, usd: 0.75, active_ms: 10_000, worker_compute_ms: 14_000, gpu_seconds: 120 },
			status: "running",
			config: {},
			createdAt: 1000,
			updatedAt: 11_000,
		});
		store.put("agents", {
			id: "agt-dir",
			runId: "run-spend-1",
			handle: "evolution-director",
			role: "planner",
			driverId: "gemini",
			model: "gemini-4",
			subtreeId: "root",
			boardChannel: "swarm",
			depth: 0,
			turns: 2,
			spent: { tokens: 10_000, usd: 0.15, exec_ms: 2000 },
			summary: "Coordinating two search basins.",
			status: "running",
			createdAt: 1000,
			updatedAt: 9000,
		});
		store.put("agents", {
			id: "agt-w1",
			runId: "run-spend-1",
			handle: "seed-simd-01",
			role: "worker",
			driverId: "claude",
			model: "claude-opus-4-6",
			parentAgentId: "agt-dir",
			subtreeId: "fam-simd",
			boardChannel: "team-fam-simd",
			depth: 1,
			turns: 3,
			spent: { tokens: 25_000, usd: 0.4, exec_ms: 8000 },
			summary: "Achieved 3.1x speedup on AVX2 lane.",
			status: "done",
			createdAt: 1500,
			updatedAt: 8000,
		});
		store.put("agents", {
			id: "agt-bound",
			runId: "run-spend-1",
			handle: "bound-analyst",
			role: "planner",
			driverId: "gemini",
			model: "gemini-4",
			subtreeId: "root",
			boardChannel: "swarm",
			depth: 0,
			turns: 1,
			spent: { tokens: 6_000, usd: 0.08, exec_ms: 1200 },
			status: "done",
			createdAt: 1100,
			updatedAt: 2300,
		});
		store.put("agents", {
			id: "agt-rev",
			runId: "run-spend-1",
			handle: "blind-reviewer-1",
			role: "reviewer",
			driverId: "grok",
			model: "grok-4.7",
			subtreeId: "fam-simd",
			boardChannel: "team-fam-simd",
			depth: 1,
			turns: 1,
			spent: { tokens: 5_000, usd: 0.07, exec_ms: 1500 },
			status: "done",
			createdAt: 7000,
			updatedAt: 8500,
		});
		store.put("agents", {
			id: "agt-dream",
			runId: "run-spend-1",
			handle: "dreamer",
			role: "explorer",
			driverId: "gemini",
			model: "gemini-4-flash",
			subtreeId: "root",
			boardChannel: "swarm",
			depth: 0,
			turns: 1,
			spent: { tokens: 4_000, usd: 0.05, exec_ms: 900 },
			status: "done",
			createdAt: 8600,
			updatedAt: 9500,
		});

		store.appendEvent({
			ts: 1050,
			runId: "run-spend-1",
			type: "decision.evaluated",
			data: {
				purpose: "adaptive_preflight_router",
				provider: "typesafe-jev",
				model: "jev-1.14.0",
				questionCount: 6,
				inputTokens: 1200,
				latencyMs: 140,
				choice: "evolution",
				confidence: 0.72,
			},
		});
		store.appendEvent({
			ts: 6500,
			runId: "run-spend-1",
			type: "decision.evaluated",
			data: {
				purpose: "researcher_checkpoint",
				provider: "typesafe-jev",
				model: "jev-1.14.0",
				questionCount: 2,
				inputTokens: 450,
				latencyMs: 120,
			},
		});
		store.appendEvent({
			ts: 2000,
			runId: "run-spend-1",
			nodeId: "agt-w1",
			type: "driver.tool_call",
			data: { tool: "bash", argsPreview: "pytest -q", driverId: "claude" },
		});
		store.appendEvent({
			ts: 2500,
			runId: "run-spend-1",
			nodeId: "agt-w1",
			type: "budget.charged",
			data: { agentId: "agt-w1", driverId: "claude", tokens: 25_000, inputTokens: 10_000, cachedTokens: 12_000, outputTokens: 3_000, usd: 0.4 },
		});
		store.appendEvent({
			ts: 2600,
			runId: "run-spend-1",
			nodeId: "agt-dir",
			type: "budget.charged",
			data: { agentId: "agt-dir", driverId: "gemini", tokens: 10_000, inputTokens: 6_000, cachedTokens: 3_000, outputTokens: 1_000, usd: 0.15 },
		});
		store.appendEvent({
			ts: 2700,
			runId: "run-spend-1",
			nodeId: "agt-bound",
			type: "budget.charged",
			data: { agentId: "agt-bound", driverId: "gemini", tokens: 6_000, inputTokens: 4_000, cachedTokens: 1_000, outputTokens: 1_000, usd: 0.08 },
		});
		store.appendEvent({
			ts: 8100,
			runId: "run-spend-1",
			nodeId: "agt-rev",
			type: "budget.charged",
			data: { agentId: "agt-rev", driverId: "grok", tokens: 5_000, inputTokens: 3_000, cachedTokens: 1_000, outputTokens: 1_000, usd: 0.07 },
		});
		store.appendEvent({
			ts: 9000,
			runId: "run-spend-1",
			nodeId: "agt-dream",
			type: "budget.charged",
			data: { agentId: "agt-dream", driverId: "gemini", tokens: 4_000, inputTokens: 3_000, cachedTokens: 500, outputTokens: 500, usd: 0.05 },
		});

		const handle = await startDashboard(store, { port: 0 });
		try {
			const htmlText = await (await fetch(`${handle.url}/`)).text();
			const cssRes = await fetch(`${handle.url}/styles.css`);
			expect(cssRes.status).toBe(200);
			const appJsText = await (await fetch(`${handle.url}/app.js`)).text();
			expect(htmlText).toContain('data-tab="topology"');
			expect(htmlText).toContain('data-tab="board"');
			expect(htmlText).toContain('data-tab="spend"');
			expect(htmlText).toContain('data-tab="telemetry"');
			expect(htmlText).toContain('data-tab="evals"');
			expect(htmlText).toContain('src="/app.js"');
			expect(appJsText).toContain("board-scope-select");
			expect(appJsText).toContain("Jev Spend");
			expect(appJsText).toContain("Extracurricular");

			const evalsRes = await fetch(`${handle.url}/evals`);
			expect(evalsRes.status).toBe(200);

			const detail = (await (await fetch(`${handle.url}/api/runs/run-spend-1`)).json()) as any;
			const t = detail.telemetry;

			// Jev telemetry
			expect(t.jev.calls).toBe(2);
			expect(t.jev.questions).toBe(8);
			expect(t.jev.inputTokens).toBe(1650);
			expect(t.jev.avgLatencyMs).toBe(130);
			expect(t.jev.byPurpose).toHaveLength(2);
			expect(t.jev.byPurpose[0].purpose).toBe("adaptive_preflight_router");

			// Spend breakdown: 25k worker + 10k planner + 15k extracurricular (6k bound + 5k reviewer + 4k dreamer) + 1650 Jev
			expect(t.spendBreakdown.agentTokens).toBe(50_000);
			expect(t.spendBreakdown.jevTokens).toBe(1650);
			expect(t.spendBreakdown.grandTotalTokens).toBe(51_650);
			expect(t.spendBreakdown.extracurricularTokens).toBe(15_000);
			expect(t.spendBreakdown.extracurricularUsd).toBeCloseTo(0.2, 5);
			expect(t.spendBreakdown.computeUnits.gpu_seconds).toBe(120);

			const extraIds = t.spendBreakdown.extracurricularByCategory.map((c: any) => c.id);
			expect(extraIds).toEqual(["bound_analyst", "reviewer", "dreamer"]);

			// Agent spend categories and latest action
			expect(t.byAgent["agt-bound"].spendGroup).toBe("extracurricular");
			expect(t.byAgent["agt-bound"].spendSubcategory).toBe("bound_analyst");
			expect(t.byAgent["agt-rev"].spendSubcategory).toBe("reviewer");
			expect(t.byAgent["agt-dream"].spendSubcategory).toBe("dreamer");
			expect(t.byAgent["agt-w1"].spendGroup).toBe("core_worker");
			expect(t.byAgent["agt-w1"].lastTool).toBe("bash");
			expect(t.byAgent["agt-w1"].lastToolArgs).toBe("pytest -q");

			// Subtree enriched summary & status breakdown
			const fam = t.families.find((f: any) => f.id === "fam-simd");
			expect(fam).toBeTruthy();
			expect(fam.doneAgents).toBe(2);
			expect(fam.tokens).toBe(30_000);
			expect(fam.latestSummary).toContain("3.1x speedup");
		} finally {
			await handle.close();
		}
	});

	it("serves separated Swarm Reddit dms, atomic post reactions endpoint, readable family channels, and agent.steered milestones", async () => {
		const store = new MemoryStore();
		store.put("runs", {
			id: "run-reddit-ui",
			topology: "evolution",
			goal: { title: "Swarm Reddit UI", text: "Verify separated DMs, reactions, and family post attribution" },
			budget: {},
			spent: {},
			status: "running",
			config: {},
			createdAt: 1000,
			updatedAt: 5000,
		});
		store.put("agents", {
			id: "agt-dir",
			runId: "run-reddit-ui",
			handle: "evolution-director",
			role: "planner",
			driverId: "codex",
			subtreeId: "root",
			boardChannel: "swarm",
			turns: 1,
			spent: {},
			status: "running",
			createdAt: 1000,
			updatedAt: 2000,
		});
		store.put("agents", {
			id: "agt-w1",
			runId: "run-reddit-ui",
			handle: "seed-alu-1",
			role: "worker",
			driverId: "codex",
			parentAgentId: "agt-dir",
			subtreeId: "fam-alu-1",
			boardChannel: "team-alu-hybrid-1",
			turns: 1,
			spent: {},
			status: "running",
			createdAt: 1100,
			updatedAt: 2100,
		});
		store.appendEvent({
			ts: 1050,
			runId: "run-reddit-ui",
			type: "evolution.family_launched",
			nodeId: "agt-dir",
			data: {
				familyId: "fam-alu-1",
				directorAgentId: "agt-dir",
				name: "alu-hybrid",
				channel: "team-alu-hybrid-1",
				hypothesis: "Dual-issue",
				nicheTag: "alu",
				depth: 1,
			},
		});
		store.put("posts", {
			id: "post-1",
			runId: "run-reddit-ui",
			board: "team-alu-hybrid-1",
			channel: "team-alu-hybrid-1",
			topic: "candidate-win",
			kind: "discovery",
			subtreeId: "root",
			visibility: "subtree",
			authorAgentId: "agt-dir",
			authorHandle: "evolution-director",
			body: "Matched by family channel even when subtreeId is root",
			seq: 1,
			createdAt: 1200,
		});
		store.put("dms", {
			id: "dm-1",
			runId: "run-reddit-ui",
			conversationKey: "agt-dir::agt-w1",
			fromAgentId: "agt-w1",
			fromHandle: "seed-alu-1",
			toAgentIds: ["agt-dir"],
			toHandles: ["evolution-director"],
			body: "Private question for director",
			seq: 1,
			createdAt: 1300,
		});
		store.appendEvent({
			ts: 1400,
			runId: "run-reddit-ui",
			type: "agent.steered",
			nodeId: "agt-w1",
			data: {
				steerId: "str-1",
				fromAgentId: "agt-dir",
				fromHandle: "evolution-director",
				targetAgentId: "agt-w1",
				targetHandle: "seed-alu-1",
				steerType: "insight_fanout",
				sourcePostId: "post-1",
				body: "Align bundles to 64B",
				via: "mcp_piggyback",
			},
		});

		const handle = await startDashboard(store, { port: 0 });
		try {
			const reactRes = await fetch(`${handle.url}/api/runs/run-reddit-ui/posts/post-1/react`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ reaction: "confirm", actorId: "agt-w1" }),
			});
			expect(reactRes.status).toBe(200);
			const reactBody = (await reactRes.json()) as any;
			expect(reactBody.post.reactions.confirm).toEqual(["agt-w1"]);

			const postRes = await fetch(`${handle.url}/api/runs/run-reddit-ui/posts`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					channel: "swarm",
					kind: "hypothesis",
					topic: "researcher-guidance",
					body: "Try unrolling inner accumulation loop by 4.",
				}),
			});
			expect(postRes.status).toBe(201);
			const createdBody = (await postRes.json()) as any;
			expect(createdBody.post.authorAgentId).toBe("human-researcher");
			expect(createdBody.post.kind).toBe("hypothesis");
			expect(createdBody.post.channel).toBe("swarm");

			const detail = (await (await fetch(`${handle.url}/api/runs/run-reddit-ui`)).json()) as any;
			expect(detail.dms).toHaveLength(1);
			expect(detail.dms[0].id).toBe("dm-1");
			const fam = detail.telemetry.families.find((f: any) => f.id === "fam-alu-1");
			expect(fam.channel).toBe("team-alu-hybrid-1");
			expect(fam.postCount).toBe(1);
			expect(detail.telemetry.milestones.some((m: any) => m.type === "agent.steered")).toBe(true);
			expect(detail.telemetry.steers).toHaveLength(1);
			expect(detail.telemetry.steers[0]).toMatchObject({
				steerType: "insight_fanout",
				sourcePostId: "post-1",
				targetAgentId: "agt-w1",
				via: "mcp_piggyback",
			});
			expect(detail.telemetry.redditStats).toMatchObject({
				publicPosts: 2,
				dmCount: 1,
				steerCount: 1,
				reactionCount: 1,
				flairsByKind: { discovery: 1, hypothesis: 1 },
			});

			const agentRes = await fetch(`${handle.url}/api/runs/run-reddit-ui/agents/agt-w1`);
			expect(agentRes.status).toBe(200);
			const agentBody = (await agentRes.json()) as any;
			expect(agentBody.dms).toHaveLength(1);
			expect(agentBody.dms[0].id).toBe("dm-1");
		} finally {
			await handle.close();
		}
	});
});
