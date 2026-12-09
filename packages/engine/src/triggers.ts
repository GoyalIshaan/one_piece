import type { EventBus, HarnessEvent } from "@one-piece/core";

export interface TriggerOptions {
	runId: string;
	bus: EventBus;
	/** Number of consecutive identical (toolSig + diffSha) turns before marking an agent stalled. */
	maxRepeatedTurns?: number;
	/** Number of consecutive identical non-polling mid-turn tool calls before marking an agent stalled (default 6). */
	maxRepeatedToolCalls?: number;
	isInCloseoutReserve: () => boolean;
	onStall?: (agentId: string, reason: string) => void;
	onReserveEntered?: (reason: string) => void;
}

const LEGITIMATE_POLL_TOOLS = [
	"evo_await",
	"await_agents",
	"board_wait",
	"dm_inbox",
	"evo_archive_status",
	"inspect_children",
	"job_status",
] as const;

function isPollingTool(toolName: string): boolean {
	const lower = toolName.toLowerCase();
	return LEGITIMATE_POLL_TOOLS.some((name) => lower === name || lower.endsWith(`_${name}`) || lower.endsWith(`__${name}`) || lower.includes(name));
}

type TriggerLifecycle =
	| { readonly status: "stopped" }
	| {
		readonly status: "active";
		readonly unsubscribe: () => void;
		reserve: { readonly fired: false } | { readonly fired: true; readonly reason: string; readonly at: number };
	};

type StallEntry =
	| { readonly state: "tracking"; readonly sig: string; readonly count: number }
	| { readonly state: "stalled"; readonly sig: string; readonly count: number };

/**
 * Pure event-driven reactive rules (zero 1 Hz polling).
 * 1. Dependency unblocking: task.status(done) -> emits task.ready for unblocked dependents
 * 2. Mechanical loop/stall detector: catches MAST FM-1.3 step repetition automatically
 * 3. Reserve closeout trigger: halts exploration at reservePct so winning code is always nominated
 */
export class TriggerEngine {
	private readonly runId: string;
	private readonly bus: EventBus;
	private readonly maxRepeats: number;
	private readonly maxRepeatedToolCalls: number;
	private readonly isInReserve: () => boolean;
	private readonly onStall?: (agentId: string, reason: string) => void;
	private readonly onReserveEntered?: (reason: string) => void;
	private readonly stallTrackers = new Map<string, StallEntry>();
	private readonly toolLoopTrackers = new Map<string, StallEntry>();
	private readonly readyNotified = new Set<string>();
	private lifecycle: TriggerLifecycle = { status: "stopped" };

	constructor(opts: TriggerOptions) {
		this.runId = opts.runId;
		this.bus = opts.bus;
		this.maxRepeats = opts.maxRepeatedTurns ?? 3;
		this.maxRepeatedToolCalls = opts.maxRepeatedToolCalls ?? 6;
		this.isInReserve = opts.isInCloseoutReserve;
		this.onStall = opts.onStall;
		this.onReserveEntered = opts.onReserveEntered;
	}

	start(): void {
		if (this.lifecycle.status === "active") return;
		const unsubscribe = this.bus.on((event) => this.handle(event));
		this.lifecycle = { status: "active", unsubscribe, reserve: { fired: false } };
	}

	stop(): void {
		if (this.lifecycle.status === "stopped") return;
		this.lifecycle.unsubscribe();
		this.lifecycle = { status: "stopped" };
	}

	private handle(event: HarnessEvent): void {
		if (this.lifecycle.status !== "active" || event.runId !== this.runId) return;

		if (event.type === "task.status" && event.data.status === "done") {
			this.checkUnblockedTasks();
		} else if (event.type === "agent.turn" && event.nodeId) {
			if (event.data.ledgerYield === true) return;
			this.toolLoopTrackers.delete(event.nodeId);
			this.checkStall(event.nodeId, event.data);
		} else if (event.type === "driver.tool_call" && event.nodeId) {
			this.checkMidTurnToolLoop(event.nodeId, event.data);
		} else if (event.type === "finding.reported" && event.nodeId) {
			this.toolLoopTrackers.delete(event.nodeId);
		} else if (event.type === "budget.charged") {
			this.checkReserve();
		}
	}

	private checkUnblockedTasks(): void {
		const tasks = this.bus.store.list("tasks", { runId: this.runId });
		const doneIds = new Set(tasks.filter((t) => t.status === "done").map((t) => t.id));
		for (const task of tasks) {
			if (task.status !== "open" || this.readyNotified.has(task.id)) continue;
			if (task.dependsOn.every((dep) => doneIds.has(dep))) {
				this.readyNotified.add(task.id);
				this.bus.emit(this.runId, "task.ready", { taskId: task.id, title: task.title });
			}
		}
	}

	private checkStall(agentId: string, data: Record<string, unknown>): void {
		const toolSig = typeof data.toolSig === "string" ? data.toolSig : "";
		const diffSha = typeof data.diffSha === "string" ? data.diffSha : "";
		if (!toolSig && !diffSha) return;
		const sig = `${toolSig}::${diffSha}`;
		const prev = this.stallTrackers.get(agentId);
		if (prev && prev.state === "tracking" && prev.sig === sig) {
			const nextCount = prev.count + 1;
			if (nextCount >= this.maxRepeats) {
				const reason = `Repeated identical no-progress state (${sig}) ${nextCount} times`;
				this.stallTrackers.set(agentId, { state: "stalled", sig, count: nextCount });
				this.bus.emit(this.runId, "agent.stalled", { agentId, reason, repeatCount: nextCount }, agentId);
				this.onStall?.(agentId, reason);
			} else {
				this.stallTrackers.set(agentId, { state: "tracking", sig, count: nextCount });
			}
		} else {
			this.stallTrackers.set(agentId, { state: "tracking", sig, count: 1 });
		}
	}

	private checkMidTurnToolLoop(agentId: string, data: Record<string, unknown>): void {
		const tool = typeof data.tool === "string" ? data.tool.trim() : "";
		if (!tool || isPollingTool(tool)) return;
		const argsPreview = typeof data.argsPreview === "string" ? data.argsPreview.trim() : "";
		// Require argsPreview so parameterless generic tool events (e.g. unnamed "tool") don't false-trigger.
		if (!argsPreview) {
			this.toolLoopTrackers.delete(agentId);
			return;
		}
		const sig = `${tool}::${argsPreview.slice(0, 512)}`;
		const prev = this.toolLoopTrackers.get(agentId);
		if (prev && prev.state === "tracking" && prev.sig === sig) {
			const nextCount = prev.count + 1;
			if (nextCount >= this.maxRepeatedToolCalls) {
				const reason = `Mid-turn repeated identical tool loop (${tool}) ${nextCount} times`;
				this.toolLoopTrackers.set(agentId, { state: "stalled", sig, count: nextCount });
				this.bus.emit(this.runId, "agent.stalled", { agentId, reason, repeatCount: nextCount }, agentId);
				this.onStall?.(agentId, reason);
			} else {
				this.toolLoopTrackers.set(agentId, { state: "tracking", sig, count: nextCount });
			}
		} else if (!prev || prev.sig !== sig) {
			this.toolLoopTrackers.set(agentId, { state: "tracking", sig, count: 1 });
		}
	}

	private checkReserve(): void {
		if (this.lifecycle.status !== "active" || this.lifecycle.reserve.fired) return;
		if (this.isInReserve()) {
			const reason = "Run entered closeout reserve; halting new exploration to verify and nominate best artifact.";
			this.lifecycle.reserve = { fired: true, reason, at: Date.now() };
			this.onReserveEntered?.(reason);
		}
	}
}
