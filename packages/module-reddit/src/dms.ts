import { createHash } from "node:crypto";
import {
	type DirectMessage,
	type DirectMessageService,
	type DmConversationSummary,
	type DmInboxOptions,
	type DmInboxResult,
	type DmSendInput,
	type DmWaitOptions,
	type DmWaitResult,
	type EventBus,
	newId,
	type ToolDefinition,
} from "@one-piece/core";
import { BoardError } from "./board.ts";

const AUTO_DEDUP_WINDOW_MS = 30_000;
const MAX_WAIT_MS = 25_000;

export function makeConversationKey(participantIds: readonly string[]): string {
	return [...new Set(participantIds.map((s) => s.trim()).filter(Boolean))].sort().join("::");
}

function computeDmFingerprint(parts: {
	runId: string;
	fromAgentId: string;
	toAgentIds: readonly string[];
	replyToId?: string;
	aboutPostId?: string;
	body: string;
}): string {
	return createHash("sha256")
		.update(
			[
				parts.runId,
				parts.fromAgentId,
				parts.toAgentIds.join(","),
				parts.replyToId ?? "",
				parts.aboutPostId ?? "",
				parts.body,
			].join("\0"),
		)
		.digest("hex")
		.slice(0, 24);
}

/**
 * Swarm Reddit — Private Direct Messages ("DM tab" for AI agents).
 * Completely separate from the public/team message board (`docs(collection='dms')`).
 * Supports 1:1 or small-group private conversations, reply auto-routing, read receipts,
 * privacy isolation (agents only see their own DMs), and zero-polling reactive waiting.
 */
export class SwarmDmService implements DirectMessageService {
	private readonly bus: EventBus;
	private readonly seqByRun = new Map<string, number>();

	constructor(bus: EventBus) {
		this.bus = bus;
	}

	private allRunDms(runId: string, participantAgentId?: string): DirectMessage[] {
		if (this.bus.store.listDirectMessages) {
			return this.bus.store.listDirectMessages(runId, participantAgentId ? { participantAgentId } : undefined);
		}
		return this.bus.store
			.list("dms", { runId })
			.filter((dm) => !participantAgentId || dm.fromAgentId === participantAgentId || dm.toAgentIds.includes(participantAgentId))
			.sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
	}

	private nextSeq(runId: string): number {
		let cur = this.seqByRun.get(runId);
		if (cur === undefined) {
			cur = 0;
			for (const dm of this.bus.store.list("dms", { runId })) {
				if (dm.seq > cur) cur = dm.seq;
			}
		}
		const next = cur + 1;
		this.seqByRun.set(runId, next);
		return next;
	}

	private resolveAgents(runId: string, rawTargets: readonly string[], excludeAgentId: string): Array<{ id: string; handle: string }> {
		const agents = this.bus.store.list("agents", { runId });
		const byId = new Map(agents.map((a) => [a.id, a]));
		const byHandleLower = new Map<string, (typeof agents)[number]>();
		for (const ag of agents) {
			if (ag.handle) byHandleLower.set(ag.handle.toLowerCase(), ag);
		}
		const out = new Map<string, string>();
		const missing: string[] = [];
		for (const raw of rawTargets) {
			const clean = raw.trim().replace(/^@+/, "");
			if (!clean) continue;
			const found = byId.get(clean) ?? byHandleLower.get(clean.toLowerCase());
			if (!found) {
				missing.push(raw);
				continue;
			}
			if (found.id === excludeAgentId) continue;
			out.set(found.id, found.handle);
		}
		if (missing.length && out.size === 0) {
			throw new BoardError(
				"not_found",
				`Unknown DM recipient(s): ${missing.join(", ")}. Call swarm_users() to see valid @handles.`,
				{ missing },
			);
		}
		return [...out.entries()].map(([id, handle]) => ({ id, handle }));
	}

	private resolveSingleAgentId(runId: string, handleOrId: string): string | undefined {
		const clean = handleOrId.trim().replace(/^@+/, "");
		if (!clean) return undefined;
		const agents = this.bus.store.list("agents", { runId });
		const found = agents.find((a) => a.id === clean || a.handle.toLowerCase() === clean.toLowerCase());
		return found?.id;
	}

	get(dmId: string): DirectMessage | undefined {
		return this.bus.store.get("dms", dmId);
	}

	send(input: DmSendInput): DirectMessage {
		const body = input.body.trim();
		if (!body) {
			throw new BoardError("invalid_input", "DM text is required.");
		}
		const sender = this.bus.store.get("agents", input.fromAgentId);
		const fromHandle = input.fromHandle?.trim() || sender?.handle || input.fromAgentId;

		let replyTarget: DirectMessage | undefined;
		let threadId: string | undefined;
		const replyToId = input.replyToId?.trim() || undefined;
		if (replyToId) {
			const target = this.bus.store.get("dms", replyToId);
			if (!target || target.runId !== input.runId) {
				throw new BoardError("not_found", `DM reply target not found: ${replyToId}`);
			}
			const isParticipant =
				target.fromAgentId === input.fromAgentId || target.toAgentIds.includes(input.fromAgentId);
			if (!isParticipant) {
				throw new BoardError("forbidden", `Cannot reply to private DM ${replyToId} you are not part of.`);
			}
			replyTarget = target;
			threadId = target.threadId ?? target.id;
		}

		const rawToList = typeof input.to === "string"
			? [input.to]
			: Array.isArray(input.to)
				? input.to
				: [];

		let resolvedTargets = rawToList.length
			? this.resolveAgents(input.runId, rawToList, input.fromAgentId)
			: [];

		// Auto-route replies back to the counterpart(s) in the conversation
		if (!resolvedTargets.length && replyTarget) {
			const counterpartIds = new Set<string>([replyTarget.fromAgentId, ...replyTarget.toAgentIds]);
			counterpartIds.delete(input.fromAgentId);
			const agents = this.bus.store.list("agents", { runId: input.runId });
			const byId = new Map(agents.map((a) => [a.id, a.handle]));
			resolvedTargets = [...counterpartIds].map((id) => ({ id, handle: byId.get(id) ?? id }));
		}

		if (!resolvedTargets.length) {
			throw new BoardError(
				"invalid_input",
				"Specify a recipient with `to` (e.g. to='@evolution-director') or reply to an existing DM with `reply_to`. Call swarm_users() to see active @handles.",
			);
		}

		const toAgentIds = resolvedTargets.map((t) => t.id).sort();
		const toHandles = toAgentIds.map((id) => resolvedTargets.find((t) => t.id === id)?.handle ?? id);
		const conversationKey = makeConversationKey([input.fromAgentId, ...toAgentIds]);

		const aboutPostId = input.aboutPostId?.trim() || undefined;
		if (aboutPostId) {
			const referenced = this.bus.store.get("posts", aboutPostId);
			if (!referenced || referenced.runId !== input.runId) {
				throw new BoardError("not_found", `Referenced board post not found: ${aboutPostId}`);
			}
		}

		const now = Date.now();
		const fp = computeDmFingerprint({
			runId: input.runId,
			fromAgentId: input.fromAgentId,
			toAgentIds,
			replyToId,
			aboutPostId,
			body,
		});
		const idemKey = input.idempotencyKey?.trim() || `auto:${fp}`;
		const existing = this.allRunDms(input.runId, input.fromAgentId)
			.reverse()
			.find(
				(d) =>
					d.fromAgentId === input.fromAgentId &&
					d.idempotencyKey === idemKey &&
					(Boolean(input.idempotencyKey) || now - d.createdAt <= AUTO_DEDUP_WINDOW_MS),
			);
		if (existing) return existing;

		const dm: DirectMessage = {
			id: newId("dm"),
			runId: input.runId,
			conversationKey,
			...(threadId ? { threadId } : {}),
			...(replyToId ? { replyToId } : {}),
			fromAgentId: input.fromAgentId,
			fromHandle,
			toAgentIds,
			toHandles,
			body,
			...(aboutPostId ? { aboutPostId } : {}),
			...(input.artifactIds?.length ? { artifactIds: input.artifactIds } : {}),
			readBy: [input.fromAgentId],
			seq: this.nextSeq(input.runId),
			idempotencyKey: idemKey,
			createdAt: now,
		};

		this.bus.save("dms", dm, input.fromAgentId);
		this.bus.emit(
			input.runId,
			"dm.sent",
			{
				dmId: dm.id,
				conversationKey: dm.conversationKey,
				fromAgentId: dm.fromAgentId,
				fromHandle: dm.fromHandle,
				toAgentIds: dm.toAgentIds,
				toHandles: dm.toHandles,
				replyToId: dm.replyToId,
				threadId: dm.threadId,
				aboutPostId: dm.aboutPostId,
			},
			input.fromAgentId,
		);
		return dm;
	}

	inbox(runId: string, agentId: string, opts: DmInboxOptions = {}): DmInboxResult {
		const mine = this.allRunDms(runId, agentId);
		const cursor = mine.at(-1)?.seq ?? 0;
		const isUnreadForMe = (dm: DirectMessage) =>
			dm.fromAgentId !== agentId && !(dm.readBy?.includes(agentId) ?? false);
		const unreadTotal = mine.filter(isUnreadForMe).length;
		const limit = Math.max(1, Math.min(40, Math.floor(opts.limit ?? 20)));

		const agents = this.bus.store.list("agents", { runId });
		const handleById = new Map(agents.map((a) => [a.id, a.handle]));

		// Messages mode: filtered to a specific counterpart, thread, or unread_only
		if (opts.withUser || opts.threadId || opts.unreadOnly) {
			let filtered = mine;
			if (opts.withUser) {
				const peerId = this.resolveSingleAgentId(runId, opts.withUser);
				if (!peerId) {
					return { mode: "messages", messages: [], unreadTotal, cursor };
				}
				filtered = filtered.filter((d) => d.fromAgentId === peerId || d.toAgentIds.includes(peerId));
			}
			if (opts.threadId) {
				filtered = filtered.filter((d) => d.id === opts.threadId || d.threadId === opts.threadId);
			}
			if (opts.unreadOnly) {
				filtered = filtered.filter(isUnreadForMe);
			}
			const shown = filtered.slice(-limit);
			if (opts.markRead !== false) {
				const toMark = shown.filter(isUnreadForMe).map((d) => d.id);
				if (toMark.length) {
					if (this.bus.store.markDirectMessagesRead) {
						this.bus.store.markDirectMessagesRead(toMark, agentId);
					} else {
						for (const dm of shown) {
							if (toMark.includes(dm.id)) {
								this.bus.store.put("dms", { ...dm, readBy: [...(dm.readBy ?? []), agentId] });
							}
						}
					}
					this.bus.emit(runId, "dm.read", { dmIds: toMark, readerAgentId: agentId }, agentId);
				}
			}
			return { mode: "messages", messages: shown, unreadTotal, cursor };
		}

		// Conversations overview mode
		const convMap = new Map<string, DirectMessage[]>();
		for (const dm of mine) {
			const list = convMap.get(dm.conversationKey) ?? [];
			list.push(dm);
			convMap.set(dm.conversationKey, list);
		}
		const conversations: DmConversationSummary[] = [...convMap.entries()]
			.map(([conversationKey, list]) => {
				const latest = list.at(-1)!;
				const participants = new Set<string>();
				for (const d of list) {
					participants.add(d.fromAgentId);
					for (const t of d.toAgentIds) participants.add(t);
				}
				participants.delete(agentId);
				const participantIds = [...participants];
				const participantHandles = participantIds.map((id) => handleById.get(id) ?? id);
				return {
					conversationKey,
					participantIds,
					participantHandles,
					messageCount: list.length,
					unreadCount: list.filter(isUnreadForMe).length,
					latest,
				};
			})
			.sort((a, b) => b.latest.seq - a.latest.seq)
			.slice(0, limit);

		return { mode: "conversations", conversations, unreadTotal, cursor };
	}

	async wait(runId: string, agentId: string, opts: DmWaitOptions = {}): Promise<DmWaitResult> {
		const timeoutMs = Math.max(50, Math.min(MAX_WAIT_MS, Math.floor(opts.timeoutMs ?? 20_000)));
		const peerId = opts.withUser ? this.resolveSingleAgentId(runId, opts.withUser) : undefined;
		if (opts.withUser && !peerId) {
			return { status: "timed_out", timedOut: true, messages: [], cursor: 0 };
		}

		const collectMatching = (): { matching: DirectMessage[]; cursor: number } => {
			const mine = this.allRunDms(runId, agentId);
			const cursor = mine.at(-1)?.seq ?? 0;
			const matching = mine.filter((dm) => {
				if (dm.fromAgentId === agentId) return false;
				if (peerId && dm.fromAgentId !== peerId) return false;
				if (opts.afterSeq !== undefined) {
					return dm.seq > opts.afterSeq;
				}
				return !(dm.readBy?.includes(agentId) ?? false);
			});
			return { matching, cursor };
		};

		const toResult = (
			snap: { matching: DirectMessage[]; cursor: number },
			reason: "matched" | "timed_out" | "aborted",
		): DmWaitResult => {
			if (snap.matching.length > 0) {
				const [first, ...rest] = snap.matching;
				return { status: "matched", timedOut: false, messages: [first!, ...rest], cursor: snap.cursor };
			}
			return {
				status: reason === "aborted" ? "aborted" : "timed_out",
				timedOut: true,
				messages: [],
				cursor: snap.cursor,
			};
		};

		const initial = collectMatching();
		if (initial.matching.length > 0) return toResult(initial, "matched");
		if (opts.signal?.aborted) return toResult(initial, "aborted");

		type WaitState =
			| { readonly kind: "waiting"; readonly timer: ReturnType<typeof setTimeout>; readonly unsub: () => void; readonly onAbort: () => void }
			| { readonly kind: "settled" };

		return new Promise<DmWaitResult>((resolve) => {
			let state: WaitState;
			const settle = (reason: "matched" | "timed_out" | "aborted") => {
				if (state.kind === "settled") return;
				const prev = state;
				state = { kind: "settled" };
				clearTimeout(prev.timer);
				prev.unsub();
				opts.signal?.removeEventListener("abort", prev.onAbort);
				resolve(toResult(collectMatching(), reason));
			};
			const onAbort = () => settle("aborted");
			const unsub = this.bus.on((ev) => {
				if (ev.runId !== runId || ev.type !== "dm.sent") return;
				if (collectMatching().matching.length > 0) settle("matched");
			});
			const timer = setTimeout(() => settle("timed_out"), timeoutMs);
			timer.unref?.();
			state = { kind: "waiting", timer, unsub, onAbort };
			opts.signal?.addEventListener("abort", onAbort, { once: true });
		});
	}
}

export interface DmToolsOptions {
	resolveHandle?: (agentId: string) => string | undefined;
	wrapWait?: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
}

function formatDmLine(dm: DirectMessage, viewerId: string, resolveHandle?: (id: string) => string | undefined): string {
	const from = dm.fromHandle ?? resolveHandle?.(dm.fromAgentId) ?? dm.fromAgentId;
	const to = dm.toHandles?.length
		? dm.toHandles.map((h) => `@${h}`).join(",")
		: dm.toAgentIds.map((id) => `@${resolveHandle?.(id) ?? id}`).join(",");
	const unreadTag = dm.fromAgentId !== viewerId && !(dm.readBy?.includes(viewerId) ?? false) ? " [UNREAD]" : "";
	const aboutTag = dm.aboutPostId ? `, about=${dm.aboutPostId}` : "";
	const replyTag = dm.replyToId ? `, reply_to=${dm.replyToId}` : "";
	return `[${dm.id}] @${from} -> ${to} (seq=${dm.seq}${replyTag}${aboutTag})${unreadTag}: ${dm.body}`;
}

export function dmTools(dms: DirectMessageService, opts: DmToolsOptions = {}): ToolDefinition[] {
	return [
		{
			name: "dm_send",
			description:
				"Swarm Reddit Direct Messages: send a private direct message to one or more swarm users away from the public message board (wakes parked Directors/Planners immediately and delivers via native steer or next tool response). Use swarm_users() to discover @handles.",
			inputSchema: {
				type: "object",
				properties: {
					to: {
						type: "string",
						description: "Recipient @handle or agent ID (comma-separated for multiple recipients). Omit when replying via reply_to.",
					},
					reply_to: { type: "string", description: "Optional DM ID to reply to (auto-routes back to the conversation counterpart)" },
					text: { type: "string", description: "Private message text" },
					about_post_id: { type: "string", description: "Optional public board post ID you are discussing privately" },
					artifact_ids: { type: "array", items: { type: "string" }, description: "Optional artifact IDs to attach" },
				},
				required: ["text"],
			},
			execute(args, ctx) {
				const text = typeof args.text === "string" ? args.text.trim() : "";
				if (!text) return { text: "dm_send rejected: text is required.", isError: true };
				const to =
					typeof args.to === "string"
						? args.to
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean)
						: Array.isArray(args.to)
							? args.to.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
							: undefined;
				const replyToId = typeof args.reply_to === "string" && args.reply_to.trim() ? args.reply_to.trim() : undefined;
				const aboutPostId = typeof args.about_post_id === "string" && args.about_post_id.trim() ? args.about_post_id.trim() : undefined;
				const artifactIds = Array.isArray(args.artifact_ids)
					? args.artifact_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
					: undefined;

				try {
					const dm = dms.send({
						runId: ctx.runId,
						fromAgentId: ctx.agentId,
						fromHandle: opts.resolveHandle?.(ctx.agentId),
						to,
						replyToId,
						body: text,
						aboutPostId,
						artifactIds,
					});
					const recipients = dm.toHandles?.length
						? dm.toHandles.map((h) => `@${h}`).join(", ")
						: dm.toAgentIds.join(", ");
					return {
						text: `Sent private DM ${dm.id} to ${recipients} (seq=${dm.seq}). They will be woken/notified automatically; check replies anytime via dm_inbox(with_user="${dm.toHandles?.[0] ?? dm.toAgentIds[0]}").`,
						data: {
							dmId: dm.id,
							conversationKey: dm.conversationKey,
							toAgentIds: dm.toAgentIds,
							toHandles: dm.toHandles,
							seq: dm.seq,
							threadId: dm.threadId,
						},
					};
				} catch (error) {
					if (error instanceof BoardError) {
						return {
							text: `dm_send rejected (${error.code}): ${error.message}`,
							isError: true,
							data: { code: error.code, ...(error.data ?? {}) },
						};
					}
					return {
						text: `dm_send error: ${error instanceof Error ? error.message : String(error)}`,
						isError: true,
					};
				}
			},
		},
		{
			name: "dm_inbox",
			description:
				"Swarm Reddit Direct Messages: list your private DM conversations, read a specific conversation (`with_user`), or wait reactively for an incoming DM reply (`wait_seconds`, 1..25s, zero polling).",
			inputSchema: {
				type: "object",
				properties: {
					with_user: { type: "string", description: "Optional @handle or agent ID to read/wait on a specific private conversation" },
					unread_only: { type: "boolean", description: "Only show unread incoming DMs (default false)" },
					limit: { type: "number", minimum: 1, maximum: 40, description: "Max conversations or messages to show (default 20)" },
					wait_seconds: {
						type: "number",
						minimum: 0,
						maximum: 25,
						description: "Optional reactive wait (1..25s) until a new unread DM arrives before returning (default 0)",
					},
				},
			},
			async execute(args, ctx) {
				const withUser = typeof args.with_user === "string" && args.with_user.trim() ? args.with_user.trim() : undefined;
				const unreadOnly = args.unread_only === true;
				const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : undefined;
				const waitSeconds = typeof args.wait_seconds === "number" && Number.isFinite(args.wait_seconds)
					? Math.max(0, Math.min(25, args.wait_seconds))
					: 0;

				if (waitSeconds > 0) {
					const runWait = () =>
						dms.wait(ctx.runId, ctx.agentId, {
							withUser,
							timeoutMs: waitSeconds * 1000,
							signal: ctx.signal,
						});
					const waited = opts.wrapWait ? await opts.wrapWait(ctx.agentId, runWait) : await runWait();
					if (!waited.messages.length) {
						return {
							text: `Timed out after ${waitSeconds}s with no new DMs${withUser ? ` from ${withUser}` : ""} (cursor=${waited.cursor}).`,
							data: { timedOut: true, count: 0, cursor: waited.cursor },
						};
					}
					// Mark waited messages as read via inbox()
					const snap = dms.inbox(ctx.runId, ctx.agentId, { withUser, unreadOnly: true, limit: limit ?? 20, markRead: true });
					const msgs = snap.messages?.length ? snap.messages : waited.messages;
					const lines = msgs.map((m) => formatDmLine(m, ctx.agentId, opts.resolveHandle));
					return {
						text: `Received ${msgs.length} private DM${msgs.length === 1 ? "" : "s"} (cursor=${waited.cursor}):\n${lines.join("\n")}\n\nReply via dm_send(reply_to="<dmId>", text="...").`,
						data: { timedOut: false, count: msgs.length, cursor: waited.cursor, messages: msgs },
					};
				}

				const res = dms.inbox(ctx.runId, ctx.agentId, { withUser, unreadOnly, limit, markRead: true });
				if (res.mode === "messages") {
					const msgs = res.messages ?? [];
					if (!msgs.length) {
						return {
							text: `No ${unreadOnly ? "unread " : ""}DMs${withUser ? ` with ${withUser}` : ""} (cursor=${res.cursor}).`,
							data: { mode: "messages", count: 0, unreadTotal: res.unreadTotal, cursor: res.cursor },
						};
					}
					const lines = msgs.map((m) => formatDmLine(m, ctx.agentId, opts.resolveHandle));
					return {
						text: `Direct Messages (${msgs.length}${withUser ? ` with ${withUser}` : ""}, cursor=${res.cursor}):\n${lines.join("\n")}\n\nReply via dm_send(reply_to="<dmId>", text="...").`,
						data: { mode: "messages", count: msgs.length, unreadTotal: res.unreadTotal, cursor: res.cursor, messages: msgs },
					};
				}

				const convs = res.conversations ?? [];
				if (!convs.length) {
					return {
						text: `DM Inbox empty (0 conversations). Use swarm_users() to see active teammates and dm_send(to="@handle", text="...") to message someone privately.`,
						data: { mode: "conversations", count: 0, unreadTotal: 0, cursor: res.cursor },
					};
				}
				const lines = convs.map((c) => {
					const peers = c.participantHandles.map((h) => `@${h}`).join(", ");
					const unreadTag = c.unreadCount > 0 ? ` [${c.unreadCount} unread]` : "";
					const preview = c.latest.body.replace(/\s+/g, " ").slice(0, 100);
					return `- ${peers} (${c.messageCount} msg${c.messageCount === 1 ? "" : "s"}${unreadTag}, latest=${c.latest.id}): "${preview}"`;
				});
				return {
					text: `DM Inbox (${convs.length} conversation${convs.length === 1 ? "" : "s"}, ${res.unreadTotal} unread, cursor=${res.cursor}):\n${lines.join("\n")}\n\nRead full thread via dm_inbox(with_user="@handle") or reply via dm_send(reply_to="<dmId>", text="...").`,
					data: { mode: "conversations", count: convs.length, unreadTotal: res.unreadTotal, cursor: res.cursor },
				};
			},
		},
	];
}
