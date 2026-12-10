import {
	assertNever,
	type EventBus,
	type IncomingAgentEnvelope,
	newId,
	type SteerType,
	type Store,
	type ToolDefinition,
	type WorkerHandle,
} from "@one-piece/core";
import type { BoardPushController } from "./push-transport.ts";

export interface ActiveSteerTarget {
	readonly handle: WorkerHandle;
	readonly isParked: boolean;
}

export interface AgentInboxRouterOptions {
	readonly runId: string;
	readonly bus: EventBus;
	readonly store: Store;
	readonly getActiveTarget: (agentId: string) => ActiveSteerTarget | undefined;
	readonly getPushController: () => BoardPushController | undefined;
}

/**
 * OS delivery plane for mentions, DMs, and live steers:
 * deduplicates envelopes, wakes parked `await_agents`/`evo_await` callers,
 * routes native steers to steer-capable drivers, and piggybacks unread envelopes
 * onto MCP tool responses with zero KV cache invalidation.
 */
export class AgentInboxRouter {
	private readonly runId: string;
	private readonly bus: EventBus;
	private readonly store: Store;
	private readonly getActiveTarget: (agentId: string) => ActiveSteerTarget | undefined;
	private readonly getPushController: () => BoardPushController | undefined;

	private readonly unreadInbox = new Map<string, IncomingAgentEnvelope[]>();
	private readonly deliveredEnvelopeIdsByAgent = new Map<string, Set<string>>();
	private readonly incomingWaiters = new Map<string, Set<() => void>>();

	constructor(opts: AgentInboxRouterOptions) {
		this.runId = opts.runId;
		this.bus = opts.bus;
		this.store = opts.store;
		this.getActiveTarget = opts.getActiveTarget;
		this.getPushController = opts.getPushController;
	}

	private envelopeKey(env: IncomingAgentEnvelope): string {
		switch (env.kind) {
			case "dm":
				return `dm:${env.dm.id}`;
			case "mention":
				return `mention:${env.post.id}`;
			case "steer":
				return `steer:${env.steerId}`;
			default:
				return assertNever(env, "Unhandled IncomingAgentEnvelope");
		}
	}

	private formatNativeSteerLine(env: IncomingAgentEnvelope): string {
		switch (env.kind) {
			case "dm": {
				const from = env.dm.fromHandle ?? env.dm.fromAgentId;
				return `[Private DM from @${from} (${env.dm.id}) — reply via dm_send(reply_to="${env.dm.id}", text="...")]: ${env.dm.body.slice(0, 600)}`;
			}
			case "mention": {
				const from = env.post.authorHandle ?? env.post.authorAgentId;
				const chan = env.post.channel ?? "swarm";
				return `[@mention in #${chan} from @${from} (${env.post.id}) — reply via board_post(reply_to="${env.post.id}", text="...")]: ${env.post.body.slice(0, 600)}`;
			}
			case "steer": {
				const from = env.fromHandle ?? env.fromAgentId;
				const ref = env.sourcePostId ? ` ref=${env.sourcePostId}` : "";
				return `[Steer (${env.steerType}) from @${from}${ref}]: ${env.body.slice(0, 600)}`;
			}
			default:
				return assertNever(env, "Unhandled IncomingAgentEnvelope");
		}
	}

	hasWaiters(agentId: string): boolean {
		const waiters = this.incomingWaiters.get(agentId);
		return Boolean(waiters && waiters.size > 0);
	}

	enqueueDelivery(
		recipientId: string,
		env: IncomingAgentEnvelope,
	): "await_wakeup" | "native_steer" | "mcp_piggyback" | "skipped" {
		const key = this.envelopeKey(env);
		let deliveredSet = this.deliveredEnvelopeIdsByAgent.get(recipientId);
		if (!deliveredSet) {
			deliveredSet = new Set<string>();
			this.deliveredEnvelopeIdsByAgent.set(recipientId, deliveredSet);
		}
		if (deliveredSet.has(key)) return "skipped";

		// 1. If recipient is currently parked in evo_await / await_agents, enqueue and wake immediately!
		const waiters = this.incomingWaiters.get(recipientId);
		if (waiters && waiters.size > 0) {
			const q = this.unreadInbox.get(recipientId) ?? [];
			if (!q.some((item) => this.envelopeKey(item) === key)) q.push(env);
			this.unreadInbox.set(recipientId, q);
			for (const wake of [...waiters]) wake();
			return "await_wakeup";
		}

		// 2. If recipient runs on a native-steer driver (e.g. Codex / Pi) and is actively executing, push native steer directly.
		const active = this.getActiveTarget(recipientId);
		if (active && !active.isParked && active.handle.selection.driver.capabilities.supportsSteer && active.handle.steer) {
			deliveredSet.add(key);
			if (env.kind === "mention") {
				this.bus.emit(
					this.runId,
					"board.delivered",
					{ postId: env.post.id, recipientAgentId: recipientId, via: "native_steer" },
					recipientId,
				);
			} else if (env.kind === "dm") {
				this.bus.emit(
					this.runId,
					"dm.delivered",
					{ dmId: env.dm.id, recipientAgentId: recipientId, via: "native_steer" },
					recipientId,
				);
			}
			void active.handle.steer(this.formatNativeSteerLine(env)).catch(() => {});
			return "native_steer";
		}

		// 3. Otherwise queue for zero-KV-invalidation piggyback onto recipient's next tool response!
		const q = this.unreadInbox.get(recipientId) ?? [];
		if (!q.some((item) => this.envelopeKey(item) === key)) q.push(env);
		this.unreadInbox.set(recipientId, q);
		return "mcp_piggyback";
	}

	/**
	 * Deliver an operational live steer to an agent via the OS delivery plane.
	 * Persists ONLY an append-only `agent.steered` event — never writes a BoardPost or DM row.
	 */
	deliverSteer(
		fromAgentId: string,
		targetAgentId: string,
		opts: { steerType: SteerType; body: string; sourcePostId?: string },
	): string {
		const steerId = newId("str");
		const body = opts.body.trim();
		const fromHandle =
			fromAgentId === "human-researcher"
				? "human-researcher"
				: (this.store.get("agents", fromAgentId)?.handle ?? fromAgentId);
		const targetHandle = this.store.get("agents", targetAgentId)?.handle;
		const env: IncomingAgentEnvelope = {
			kind: "steer",
			steerId,
			fromAgentId,
			fromHandle,
			steerType: opts.steerType,
			...(opts.sourcePostId ? { sourcePostId: opts.sourcePostId } : {}),
			body,
			createdAt: Date.now(),
		};
		const route = this.enqueueDelivery(targetAgentId, env);
		const via: "native_steer" | "mcp_piggyback" | "await_wakeup" = route === "skipped" ? "mcp_piggyback" : route;
		this.bus.emit(
			this.runId,
			"agent.steered",
			{
				steerId,
				fromAgentId,
				fromHandle,
				targetAgentId,
				targetHandle,
				steerType: opts.steerType,
				...(opts.sourcePostId ? { sourcePostId: opts.sourcePostId } : {}),
				body,
				via,
			},
			targetAgentId,
		);
		if (opts.sourcePostId) {
			this.bus.emit(
				this.runId,
				"board.delivered",
				{ postId: opts.sourcePostId, recipientAgentId: targetAgentId, via },
				targetAgentId,
			);
		}
		return steerId;
	}

	drainIncomingMessages(
		agentId: string,
		via: "mcp_piggyback" | "await_wakeup" | "native_steer" = "mcp_piggyback",
	): IncomingAgentEnvelope[] {
		const queued = this.unreadInbox.get(agentId);
		if (!queued?.length) return [];
		this.unreadInbox.delete(agentId);
		let deliveredSet = this.deliveredEnvelopeIdsByAgent.get(agentId);
		if (!deliveredSet) {
			deliveredSet = new Set<string>();
			this.deliveredEnvelopeIdsByAgent.set(agentId, deliveredSet);
		}
		const fresh: IncomingAgentEnvelope[] = [];
		const readDmIds: string[] = [];
		for (const env of queued) {
			const key = this.envelopeKey(env);
			if (deliveredSet.has(key)) continue;
			deliveredSet.add(key);
			fresh.push(env);
			if (env.kind === "mention") {
				this.bus.emit(
					this.runId,
					"board.delivered",
					{ postId: env.post.id, recipientAgentId: agentId, via },
					agentId,
				);
			} else if (env.kind === "dm") {
				this.bus.emit(
					this.runId,
					"dm.delivered",
					{ dmId: env.dm.id, recipientAgentId: agentId, via },
					agentId,
				);
				if (via === "await_wakeup") readDmIds.push(env.dm.id);
			}
		}
		if (readDmIds.length) {
			this.store.markDirectMessagesRead?.(readDmIds, agentId);
			this.bus.emit(this.runId, "dm.read", { dmIds: readDmIds, readerAgentId: agentId }, agentId);
		}
		return fresh;
	}

	waitForIncomingMessage(agentId: string, signal?: AbortSignal): Promise<IncomingAgentEnvelope[]> {
		const existing = this.unreadInbox.get(agentId);
		if (existing && existing.length > 0) {
			return Promise.resolve(this.drainIncomingMessages(agentId, "await_wakeup"));
		}
		if (signal?.aborted) {
			return Promise.resolve([]);
		}
		return new Promise<IncomingAgentEnvelope[]>((resolve) => {
			let settled = false;
			let waiters = this.incomingWaiters.get(agentId);
			if (!waiters) {
				waiters = new Set<() => void>();
				this.incomingWaiters.set(agentId, waiters);
			}
			const finish = (drain: boolean) => {
				if (settled) return;
				settled = true;
				waiters!.delete(onWake);
				if (waiters!.size === 0) this.incomingWaiters.delete(agentId);
				signal?.removeEventListener("abort", onAbort);
				resolve(drain ? this.drainIncomingMessages(agentId, "await_wakeup") : []);
			};
			const onWake = () => finish(true);
			const onAbort = () => finish(false);
			waiters.add(onWake);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	private formatIncomingMessagesFooter(envelopes: readonly IncomingAgentEnvelope[]): string {
		if (!envelopes.length) return "";
		const hasDm = envelopes.some((e) => e.kind === "dm");
		const hasMention = envelopes.some((e) => e.kind === "mention");
		const lines = envelopes.map((env) => {
			switch (env.kind) {
				case "dm": {
					const who = env.dm.fromHandle ?? env.dm.fromAgentId;
					return `- [${env.dm.id}] Private DM from @${who}: ${env.dm.body.slice(0, 600)}`;
				}
				case "mention": {
					const who = env.post.authorHandle ?? env.post.authorAgentId;
					const chan = env.post.channel ?? "swarm";
					return `- [${env.post.id}] @mention in #${chan} from @${who} (topic=${env.post.topic}): ${env.post.body.slice(0, 600)}`;
				}
				case "steer": {
					const who = env.fromHandle ?? env.fromAgentId;
					const ref = env.sourcePostId ? ` (ref ${env.sourcePostId})` : "";
					return `- [${env.steerId}] Steer (${env.steerType}) from @${who}${ref}: ${env.body.slice(0, 600)}`;
				}
				default:
					return assertNever(env, "Unhandled IncomingAgentEnvelope");
			}
		});
		const hints: string[] = [];
		if (hasDm) hints.push('reply privately via dm_send(reply_to="<dmId>", text="...")');
		if (hasMention) hints.push('reply on board via board_post(reply_to="<postId>", text="...")');
		const hintStr = hints.length ? ` — ${hints.join(" | ")}` : "";
		return `\n\n---\n[Incoming Updates (${envelopes.length})${hintStr}]\n${lines.join("\n")}`;
	}

	wrapToolsWithInboxPiggyback(agentId: string, tools: ToolDefinition[]): ToolDefinition[] {
		return tools.map((tool) => ({
			...tool,
			execute: async (args, ctx) => {
				const out = await tool.execute(args, ctx);
				let result = out;
				const unread = this.drainIncomingMessages(agentId, "mcp_piggyback");
				const pushController = this.getPushController();
				if (unread.length) {
					const footer = this.formatIncomingMessagesFooter(unread);
					const notificationBytes = Buffer.byteLength(footer);
					const piggybackPostIds = unread
						.filter((env): env is Extract<IncomingAgentEnvelope, { kind: "mention" }> => env.kind === "mention")
						.map((env) => env.post.id);
					if (pushController && piggybackPostIds.length) {
						pushController.markSeen(agentId, piggybackPostIds);
					}
					const prevData = result.data && typeof result.data === "object" ? (result.data as Record<string, unknown>) : {};
					const prevReturned = Array.isArray(prevData.returnedPostIds)
						? (prevData.returnedPostIds as unknown[]).filter((x): x is string => typeof x === "string")
						: undefined;
					const mergedReturned =
						piggybackPostIds.length > 0
							? [...new Set([...(prevReturned ?? []), ...piggybackPostIds])]
							: prevReturned;
					result = {
						...result,
						text: `${result.text}${footer}`,
						data: {
							...prevData,
							notificationBytes,
							...(mergedReturned !== undefined ? { returnedPostIds: mergedReturned } : {}),
						},
					};
				}
				if (pushController) {
					result = pushController.appendMcpPiggyback(agentId, tool.name, result);
				}
				return result;
			},
		}));
	}

	clearWaiters(): void {
		this.incomingWaiters.clear();
	}
}
