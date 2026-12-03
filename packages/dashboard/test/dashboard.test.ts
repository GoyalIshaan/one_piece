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

		const handle = await startDashboard(store, { port: 0 });
		try {
			const html = await fetch(`${handle.url}/`);
			expect(html.status).toBe(200);
			const htmlText = await html.text();
			expect(htmlText).toContain("one_piece v2");
			expect(htmlText).toContain("Topology");
			expect(htmlText).toContain("Message Board");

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

			const tailEvs = (await (await fetch(`${handle.url}/api/runs/run-1/events?tail=1&limit=2`)).json()) as any;
			expect(tailEvs.events).toHaveLength(2);
			expect(tailEvs.events[1].type).toBe("quota.retry");
			expect(tailEvs.total).toBe(7);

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
});
