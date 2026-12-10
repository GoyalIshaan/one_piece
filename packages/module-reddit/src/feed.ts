import type { AgentRecord, BoardPost, BoardPostKind, Store, ToolDefinition } from "@one-piece/core";
import { isLegacyDmPost, normalizeChannel, postChannel } from "./board.ts";
import { tokenizeBoardText } from "./search.ts";

export type FeedItemUrgency = "normal" | "urgent";

export type FeedItemReason =
	| "mention"
	| "thread_reply"
	| "jev_urgent"
	| "jev_relevant"
	| "heuristic_urgent"
	| "heuristic_relevant";

export interface AgentInterestProfile {
	readonly agentId: string;
	readonly handle?: string;
	readonly role: string;
	readonly subtreeId?: string;
	readonly boardChannel?: string;
	readonly taskBrief: string;
	readonly ownedPaths: readonly string[];
	readonly recentFiles: readonly string[];
}

export interface FeedQueueEntry {
	readonly postId: string;
	readonly seq: number;
	readonly relevanceScore: number;
	readonly urgency: FeedItemUrgency;
	readonly reason: FeedItemReason;
	readonly enqueuedAtMs: number;
	/** Optional lifecycle tag when re-surfacing an edited or retracted (`outdated`) post. */
	readonly updatedTag?: "edited" | "outdated";
}

export interface AgentFeedState {
	readonly queue: Map<string, FeedQueueEntry>;
	readonly seenPostIds: Set<string>;
	/** Timestamp (ms) when each post ID was marked seen by this agent (prevents edit races overwriting newer reads). */
	readonly seenAtMs: Map<string, number>;
	/** Monotonic logical sequence when each post ID was marked seen (immune to same-ms wall-clock ties). */
	readonly seenSeq: Map<string, number>;
	readonly participatedThreadIds: Set<string>;
	lastNotifyAtMs: number;
	lastUrgentNotifyAtMs: number;
	notifiesThisTurn: number;
	/** Count of newly enqueued/upgraded items since the agent was last notified or popped its feed. */
	unreadArrivalsSinceLastNotify: number;
	/** Count of newly enqueued/upgraded URGENT items since the agent was last notified or popped its feed. */
	urgentArrivalsSinceLastNotify: number;
	/** Sliding-window timestamps (ms) of recent relevant arrivals for adaptive batch sizing. */
	readonly recentArrivalTimestampsMs: number[];
}

export interface PoppedFeedItem {
	readonly postId: string;
	readonly seq: number;
	readonly channel: string;
	readonly kind: BoardPostKind;
	readonly authorLabel: string;
	readonly snippet: string;
	readonly relevanceScore: number;
	readonly urgency: FeedItemUrgency;
	readonly reason: FeedItemReason;
	readonly updatedTag?: "edited" | "outdated";
}

export interface PopFeedResult {
	readonly agentId: string;
	readonly items: readonly PoppedFeedItem[];
	readonly postIds: readonly string[];
	readonly remainingCount: number;
	readonly remainingUrgentCount: number;
	readonly hasUrgent: boolean;
	readonly text: string;
	readonly bytes: number;
}

export interface PopFeedOptions {
	readonly limit?: number;
	readonly maxBytes?: number;
	readonly peek?: boolean;
	readonly urgentOnly?: boolean;
	readonly snippetChars?: number;
	readonly now?: number;
}

export interface FeedStatusSnapshot {
	readonly count: number;
	readonly urgentCount: number;
	readonly relevanceMass: number;
	readonly topEntries: readonly FeedQueueEntry[];
}

export interface FeedToolProvider {
	readFeed(agentId: string, opts?: { limit?: number; peek?: boolean }): PopFeedResult | undefined;
}

export interface PersonalizedFeedQueueOptions {
	readonly runId: string;
	readonly store: Store;
	readonly maxQueuePerAgent?: number;
	readonly resolveHandle?: (agentId: string) => string | undefined;
}

const HIGH_SIGNAL_KINDS: ReadonlySet<BoardPostKind> = new Set<BoardPostKind>([
	"blocker",
	"discovery",
	"counterexample",
	"dead_end",
	"bound_estimate",
]);

const DEFAULT_MAX_QUEUE_PER_AGENT = 32;
const DEFAULT_POP_LIMIT = 8;
const DEFAULT_PUSH_MAX_BYTES = 2_400;
const DEFAULT_PULL_MAX_BYTES = 6_000;
const DEFAULT_SNIPPET_CHARS = 240;

const FEED_ACTION_FOOTER =
	'Action: Incorporate relevant updates above without duplicating work. Call board_visit("<id>") for full details, and cite relevant [postId]s in board_post(references=[...]).';

function postSeq(post: BoardPost): number {
	return post.seq ?? 0;
}

function isHiddenPost(post: BoardPost): boolean {
	return Boolean(post.supersededBy || post.outdated);
}

function compactSnippet(post: BoardPost, maxChars = DEFAULT_SNIPPET_CHARS): string {
	const raw = (post.summary && post.summary.trim() ? post.summary : post.body).replace(/\s+/g, " ").trim();
	if (raw.length <= maxChars) return raw;
	return `${raw.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`;
}

function truncateUtf8(str: string, maxBytes: number): string {
	if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
	let lo = 0;
	let hi = str.length;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(`${str.slice(0, mid)}…`, "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	return `${str.slice(0, lo).trimEnd()}…`;
}

function compareFeedPriorityDesc(a: FeedQueueEntry, b: FeedQueueEntry): number {
	const urgDiff = (b.urgency === "urgent" ? 1 : 0) - (a.urgency === "urgent" ? 1 : 0);
	if (urgDiff !== 0) return urgDiff;
	if (Math.abs(b.relevanceScore - a.relevanceScore) > 1e-6) {
		return b.relevanceScore - a.relevanceScore;
	}
	return b.seq - a.seq;
}

function normalizePathTokens(rawPath: string): {
	full: string;
	fileBase?: string;
	isDir: boolean;
	deepDirs: string[];
} {
	const trimmed = rawPath.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase().trim();
	const trailingSlash = trimmed.endsWith("/");
	const cleaned = trimmed.replace(/\/+$/, "");
	const parts = cleaned.split("/").filter(Boolean);
	const last = parts.at(-1) ?? "";
	const hasFileExt = !trailingSlash && /\.[a-z0-9]{1,8}$/i.test(last);
	const isDir = trailingSlash || !hasFileExt;
	// For directory-style paths (e.g. `dulwich/` or `packages/engine`), never match the broad top-level root segment;
	// only deeper subdirectories (index >= 1) count as directory hits.
	const dirParts = isDir ? parts.slice(1) : parts.slice(1, -1);
	const deepDirs = dirParts.filter((d) => d.length >= 3 && d !== "src" && d !== "tests" && d !== "test" && d !== "lib");
	return {
		full: cleaned,
		fileBase: hasFileExt ? last : undefined,
		isDir,
		deepDirs,
	};
}

/**
 * Deterministic `[0, 2]` relevance scorer used as an automatic fallback whenever Jev is
 * absent, offline, or times out. Mirrors Jev's 3-level rubric (0=ignore, 1=queue, 2=urgent).
 */
export function scorePostHeuristicFallback(
	post: BoardPost,
	profile: AgentInterestProfile,
	opts: { participatedThreads?: ReadonlySet<string> } = {},
): number {
	if (post.authorAgentId === profile.agentId) return 0;
	if (post.mentions?.includes(profile.agentId)) return 2.0;
	if (opts.participatedThreads?.has(post.threadId ?? post.id)) return 1.85;

	const postText = `${post.summary ?? ""} ${post.topic ?? ""} ${post.body ?? ""}`.toLowerCase();
	const postTokens = new Set(tokenizeBoardText(postText));

	let score = 0;
	const allPaths = [...profile.ownedPaths, ...profile.recentFiles];
	let exactPathHit = false;
	let dirHit = false;
	for (const rawPath of allPaths) {
		const { full, fileBase, isDir, deepDirs } = normalizePathTokens(rawPath);
		if (!full) continue;
		// Exact path hit: multi-segment path (e.g. `dulwich/client.py` or `dulwich/contrib`), or a concrete filename with extension.
		// Never treat a single-segment broad directory like `dulwich/` as an exact path hit.
		const hasSubpath = full.includes("/");
		if ((hasSubpath || !isDir) && full.length >= 4 && postText.includes(full)) {
			exactPathHit = true;
			break;
		}
		if (fileBase && fileBase.length >= 4 && postText.includes(fileBase)) {
			exactPathHit = true;
			break;
		}
		if (!dirHit && deepDirs.some((d) => postText.includes(d))) {
			dirHit = true;
		}
	}
	if (exactPathHit) score += 0.95;
	else if (dirHit) score += 0.45;

	// Lexical overlap with task brief (excluding very short stopwords).
	const briefTokens = [...new Set(tokenizeBoardText(profile.taskBrief).filter((t) => t.length >= 4))];
	if (briefTokens.length > 0 && postTokens.size > 0) {
		let hits = 0;
		for (const t of briefTokens) {
			if (postTokens.has(t)) hits += 1;
		}
		const overlapRatio = hits / Math.min(12, briefTokens.length);
		score += Math.min(0.7, overlapRatio * 0.9);
	}

	// Same subtree proximity.
	if (profile.subtreeId && post.subtreeId && profile.subtreeId === post.subtreeId) {
		score += 0.35;
	}

	// High-signal flair boost (stronger when there is already topical/file overlap).
	const kind: BoardPostKind = post.kind ?? "update";
	if (HIGH_SIGNAL_KINDS.has(kind)) {
		if (kind === "blocker" || kind === "counterexample") {
			score += score > 0.25 ? 0.5 : 0.25;
		} else if (score > 0.2) {
			score += 0.25;
		}
	}

	// Planners care slightly more about cross-cutting discoveries/blockers from their swarm.
	if ((profile.role === "planner" || profile.role === "root") && (kind === "blocker" || kind === "discovery" || kind === "counterexample")) {
		score += 0.25;
	}

	return Math.max(0, Math.min(2, Number(score.toFixed(4))));
}

/**
 * Per-agent pop-on-read Personalized Feed Queue for Arm C (`jev-feed`).
 * Replaces Arm B's linear `seq` cursor with a priority queue + `seenPostIds` set so
 * out-of-order relevance delivery never suffers head-of-line cursor blocking or overflow drops.
 */
export class PersonalizedFeedQueue implements FeedToolProvider {
	private readonly runId: string;
	private readonly store: Store;
	readonly capacity: number;
	private readonly resolveHandle?: (agentId: string) => string | undefined;
	private readonly states = new Map<string, AgentFeedState>();
	private eventClock = 0;

	constructor(opts: PersonalizedFeedQueueOptions) {
		this.runId = opts.runId;
		this.store = opts.store;
		this.capacity = Math.max(4, Math.floor(opts.maxQueuePerAgent ?? DEFAULT_MAX_QUEUE_PER_AGENT));
		this.resolveHandle = opts.resolveHandle;
	}

	private ensureState(agentId: string): AgentFeedState {
		let st = this.states.get(agentId);
		if (!st) {
			st = {
				queue: new Map<string, FeedQueueEntry>(),
				seenPostIds: new Set<string>(),
				seenAtMs: new Map<string, number>(),
				seenSeq: new Map<string, number>(),
				participatedThreadIds: new Set<string>(),
				lastNotifyAtMs: 0,
				lastUrgentNotifyAtMs: 0,
				notifiesThisTurn: 0,
				unreadArrivalsSinceLastNotify: 0,
				urgentArrivalsSinceLastNotify: 0,
				recentArrivalTimestampsMs: [],
			};
			this.states.set(agentId, st);
		}
		return st;
	}

	getState(agentId: string): Readonly<AgentFeedState> {
		return this.ensureState(agentId);
	}

	resetTurnNotifies(agentId: string): void {
		this.ensureState(agentId).notifiesThisTurn = 0;
	}

	recordNotify(agentId: string, opts: { isUrgent?: boolean; now?: number } = {}): void {
		const st = this.ensureState(agentId);
		const now = opts.now ?? Date.now();
		st.lastNotifyAtMs = now;
		if (opts.isUrgent) st.lastUrgentNotifyAtMs = now;
		st.notifiesThisTurn += 1;
		st.unreadArrivalsSinceLastNotify = 0;
		if (opts.isUrgent) {
			st.urgentArrivalsSinceLastNotify = 0;
		}
	}

	hasSeen(agentId: string, postId: string): boolean {
		return this.ensureState(agentId).seenPostIds.has(postId);
	}

	getSeenAtMs(agentId: string, postId: string): number | undefined {
		return this.ensureState(agentId).seenAtMs.get(postId);
	}

	isQueued(agentId: string, postId: string): boolean {
		return this.ensureState(agentId).queue.has(postId);
	}

	hasParticipatedInThread(agentId: string, threadId: string): boolean {
		return this.ensureState(agentId).participatedThreadIds.has(threadId);
	}

	/** Allocate a monotonic logical sequence number for ordering edits/retractions vs reads. */
	captureEventSeq(): number {
		return ++this.eventClock;
	}

	/** Record a newly published post (marks author seen and tracks thread participation). */
	recordPost(post: BoardPost, nowMs = Date.now()): void {
		if (post.runId !== this.runId || isLegacyDmPost(post)) return;
		const authorSt = this.ensureState(post.authorAgentId);
		authorSt.seenPostIds.add(post.id);
		authorSt.seenAtMs.set(post.id, nowMs);
		authorSt.seenSeq.set(post.id, ++this.eventClock);
		authorSt.queue.delete(post.id);
		authorSt.participatedThreadIds.add(post.threadId ?? post.id);
	}

	/** Count how many relevant items entered `agentId`'s feed within `[nowMs - windowMs, nowMs]`. */
	countRecentArrivals(agentId: string, nowMs: number, windowMs = 120_000): number {
		const st = this.ensureState(agentId);
		const cutoff = nowMs - Math.max(1_000, windowMs);
		while (st.recentArrivalTimestampsMs.length > 0 && st.recentArrivalTimestampsMs[0]! < cutoff) {
			st.recentArrivalTimestampsMs.shift();
		}
		return st.recentArrivalTimestampsMs.length;
	}

	/** Mark post IDs as already seen/read by `agentId`, removing them from its pending feed queue. */
	markSeen(agentId: string, postIds: readonly string[], nowMs = Date.now()): void {
		if (!postIds.length) return;
		const st = this.ensureState(agentId);
		for (const pid of postIds) {
			if (!pid) continue;
			st.seenPostIds.add(pid);
			st.seenAtMs.set(pid, nowMs);
			st.seenSeq.set(pid, ++this.eventClock);
			st.queue.delete(pid);
		}
	}

	/** Allow a previously seen post to be re-enqueued after a meaningful edit or retraction. */
	unmarkSeen(agentId: string, postId: string): void {
		if (!postId) return;
		const st = this.ensureState(agentId);
		st.seenPostIds.delete(postId);
		st.seenAtMs.delete(postId);
		st.seenSeq.delete(postId);
	}

	/**
	 * Atomically re-enqueue an edited or retracted post ONLY if the agent did not already read it
	 * after the edit/retraction occurred, and ONLY clearing `seenPostIds` if the entry actually survives enqueue + eviction.
	 */
	requeueUpdated(
		agentId: string,
		entry: FeedQueueEntry,
		opts: { ifSeenBeforeMs: number; ifSeenBeforeSeq?: number },
	): boolean {
		const st = this.ensureState(agentId);
		const prevSeenAt = st.seenAtMs.get(entry.postId);
		const prevSeenSeq = st.seenSeq.get(entry.postId);
		if (st.seenPostIds.has(entry.postId)) {
			if (opts.ifSeenBeforeSeq !== undefined && prevSeenSeq !== undefined) {
				if (prevSeenSeq > opts.ifSeenBeforeSeq) {
					// Agent already read this post AFTER the edit/retraction occurred (e.g. via board_visit while Jev scored).
					return false;
				}
			} else if (prevSeenAt !== undefined && prevSeenAt > opts.ifSeenBeforeMs) {
				return false;
			}
		}
		const wasSeen = st.seenPostIds.has(entry.postId);
		if (wasSeen) {
			st.seenPostIds.delete(entry.postId);
			st.seenAtMs.delete(entry.postId);
			st.seenSeq.delete(entry.postId);
		}
		const added = this.enqueue(agentId, entry);
		if (!added && wasSeen) {
			// Roll back seen state atomically so a rejected or immediately-evicted post is never silently lost.
			st.seenPostIds.add(entry.postId);
			if (prevSeenAt !== undefined) st.seenAtMs.set(entry.postId, prevSeenAt);
			if (prevSeenSeq !== undefined) st.seenSeq.set(entry.postId, prevSeenSeq);
		}
		return added;
	}

	/** Check whether `post` is within `agentId`'s channel/subtree/thread visibility boundary. */
	isPostVisibleToAgent(post: BoardPost, agentId: string, allAgents?: readonly AgentRecord[]): boolean {
		if (post.runId !== this.runId || isLegacyDmPost(post) || isHiddenPost(post)) return false;
		if (post.authorAgentId === agentId) return false;
		const st = this.ensureState(agentId);
		if (post.mentions?.includes(agentId)) return true;
		if (st.participatedThreadIds.has(post.threadId ?? post.id)) return true;
		const chan = postChannel(post);
		if (chan === "swarm" || (post.visibility ?? "global") === "global") return true;

		const agent = this.store.get("agents", agentId);
		if (!agent) return false;
		const visibleSubtrees = new Set<string>();
		const visibleChannels = new Set<string>();
		if (agent.subtreeId) visibleSubtrees.add(agent.subtreeId);
		const ownChan = normalizeChannel(agent.boardChannel);
		if (ownChan) visibleChannels.add(ownChan);

		if (agent.role === "planner" || agent.role === "root") {
			const agents = allAgents ?? this.store.list("agents", { runId: this.runId });
			const ownSub = agent.subtreeId;
			for (const other of agents) {
				if (other.id === agent.id) continue;
				const isDirectChild = other.parentAgentId === agent.id;
				const isDescendant = Boolean(
					ownSub && ownSub !== "root" && other.subtreeId && other.subtreeId.startsWith(`${ownSub}/`),
				);
				if (isDirectChild || isDescendant) {
					if (other.subtreeId) visibleSubtrees.add(other.subtreeId);
					const ch = normalizeChannel(other.boardChannel);
					if (ch) visibleChannels.add(ch);
				}
			}
		}

		if (post.subtreeId && visibleSubtrees.has(post.subtreeId)) return true;
		if (visibleChannels.has(chan)) return true;
		return false;
	}

	/**
	 * Enqueue a relevant post into `agentId`'s personal feed queue.
	 * Returns true if the post was newly inserted or upgraded to `urgent`.
	 */
	enqueue(agentId: string, entry: FeedQueueEntry): boolean {
		const st = this.ensureState(agentId);
		if (st.seenPostIds.has(entry.postId)) return false;
		const post = this.store.get("posts", entry.postId);
		const allowOutdatedNotice = entry.updatedTag === "outdated";
		if (!post || post.runId !== this.runId || isLegacyDmPost(post) || (!allowOutdatedNotice && isHiddenPost(post))) {
			return false;
		}
		if (post.authorAgentId === agentId && !allowOutdatedNotice) {
			st.seenPostIds.add(entry.postId);
			return false;
		}

		const existing = st.queue.get(entry.postId);
		if (existing) {
			const upgradedUrgency = existing.urgency !== "urgent" && entry.urgency === "urgent";
			const higherScore = entry.relevanceScore > existing.relevanceScore + 1e-6;
			const tagChanged = Boolean(entry.updatedTag && entry.updatedTag !== existing.updatedTag);
			if (!upgradedUrgency && !higherScore && !tagChanged) return false;
			st.queue.set(entry.postId, {
				...existing,
				relevanceScore: Math.max(existing.relevanceScore, entry.relevanceScore),
				urgency: upgradedUrgency ? "urgent" : existing.urgency,
				reason: upgradedUrgency ? entry.reason : existing.reason,
				updatedTag: entry.updatedTag ?? existing.updatedTag,
			});
			if (upgradedUrgency || tagChanged) {
				st.unreadArrivalsSinceLastNotify += 1;
				if (upgradedUrgency) st.urgentArrivalsSinceLastNotify += 1;
			}
			return upgradedUrgency || tagChanged;
		}

		st.queue.set(entry.postId, entry);
		if (st.queue.size > this.capacity) {
			// Evict lowest-priority entry (normal before urgent, lowest score, oldest seq).
			const sorted = [...st.queue.values()].sort(compareFeedPriorityDesc);
			while (sorted.length > this.capacity) {
				const victim = sorted.pop();
				if (victim) st.queue.delete(victim.postId);
			}
		}
		// Only record arrival if the newly inserted entry actually survived eviction!
		if (!st.queue.has(entry.postId)) return false;

		st.unreadArrivalsSinceLastNotify += 1;
		st.recentArrivalTimestampsMs.push(entry.enqueuedAtMs);
		if (st.recentArrivalTimestampsMs.length > 128) {
			st.recentArrivalTimestampsMs.splice(0, st.recentArrivalTimestampsMs.length - 128);
		}
		if (entry.urgency === "urgent") {
			st.urgentArrivalsSinceLastNotify += 1;
		}
		return true;
	}

	/** Prune any queued posts that have been marked outdated or superseded since enqueue (preserving explicit retraction alerts). */
	pruneHidden(agentId: string): void {
		const st = this.ensureState(agentId);
		if (!st.queue.size) return;
		for (const [pid, entry] of [...st.queue.entries()]) {
			const post = this.store.get("posts", pid);
			if (!post || isLegacyDmPost(post)) {
				st.queue.delete(pid);
				continue;
			}
			if (entry.updatedTag !== "outdated" && isHiddenPost(post)) {
				st.queue.delete(pid);
			}
		}
	}

	peekStatus(agentId: string): FeedStatusSnapshot {
		this.pruneHidden(agentId);
		const st = this.ensureState(agentId);
		const entries = [...st.queue.values()].sort(compareFeedPriorityDesc);
		let urgentCount = 0;
		let relevanceMass = 0;
		for (const e of entries) {
			if (e.urgency === "urgent") urgentCount += 1;
			relevanceMass += e.relevanceScore;
		}
		return {
			count: entries.length,
			urgentCount,
			relevanceMass: Number(relevanceMass.toFixed(4)),
			topEntries: entries,
		};
	}

	private resolveAuthor(post: BoardPost): string {
		const h =
			post.authorHandle ??
			this.resolveHandle?.(post.authorAgentId) ??
			this.store.get("agents", post.authorAgentId)?.handle;
		return h ? `@${h}` : post.authorAgentId;
	}

	/**
	 * Pop (or peek) the highest-priority unread items from `agentId`'s personal feed queue.
	 * When `peek` is false (default), popped items are removed from the queue and added to `seenPostIds`.
	 */
	pop(agentId: string, opts: PopFeedOptions = {}): PopFeedResult | undefined {
		this.pruneHidden(agentId);
		const st = this.ensureState(agentId);
		if (!st.queue.size) return undefined;

		const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? DEFAULT_POP_LIMIT)));
		const maxBytes = Math.max(256, Math.floor(opts.maxBytes ?? DEFAULT_PUSH_MAX_BYTES));
		const snippetChars = Math.max(40, Math.floor(opts.snippetChars ?? DEFAULT_SNIPPET_CHARS));
		const peek = opts.peek === true;

		let sorted = [...st.queue.values()].sort(compareFeedPriorityDesc);
		if (opts.urgentOnly) {
			sorted = sorted.filter((e) => e.urgency === "urgent");
		}
		if (!sorted.length) return undefined;

		const formatLine = (item: PoppedFeedItem): string => {
			const updatePrefix =
				item.updatedTag === "outdated"
					? "OUTDATED/RETRACTED · "
					: item.updatedTag === "edited"
						? "EDITED · "
						: "";
			const tag =
				item.reason === "mention"
					? "URGENT · @mention · "
					: item.reason === "thread_reply"
						? "URGENT · thread reply · "
						: item.urgency === "urgent"
							? `URGENT (rel=${item.relevanceScore.toFixed(2)}) · `
							: `rel=${item.relevanceScore.toFixed(2)} · `;
			return `- [${item.postId}] (${updatePrefix}${tag}#${item.channel} · ${item.kind} · ${item.authorLabel} · seq=${item.seq}): ${item.snippet}`;
		};

		const renderBlock = (lines: readonly string[], remaining: number): string => {
			const modeLabel = peek ? "Swarm Feed Preview" : "Swarm Feed";
			const remStr = remaining > 0 ? ` · ${remaining} more queued` : " · queue clear";
			const header = `[${modeLabel} · ${lines.length} relevant post${lines.length === 1 ? "" : "s"}${remStr}]`;
			const parts = [header, ...lines];
			if (remaining > 0) {
				parts.push(`(+${remaining} more relevant post${remaining === 1 ? "" : "s"} in your feed — call board_feed() to read next batch)`);
			}
			parts.push(FEED_ACTION_FOOTER);
			return parts.join("\n");
		};

		const packedItems: PoppedFeedItem[] = [];
		const packedLines: string[] = [];

		for (const entry of sorted) {
			if (packedItems.length >= limit) break;
			const post = this.store.get("posts", entry.postId);
			if (!post || (entry.updatedTag !== "outdated" && isHiddenPost(post))) continue;
			const snippet =
				entry.updatedTag === "outdated"
					? `[RETRACTED: ${post.outdatedReason ?? "marked outdated"}] ${compactSnippet(post, Math.max(80, snippetChars - 48))}`
					: compactSnippet(post, snippetChars);
			const item: PoppedFeedItem = {
				postId: post.id,
				seq: postSeq(post),
				channel: postChannel(post),
				kind: post.kind ?? "update",
				authorLabel: this.resolveAuthor(post),
				snippet,
				relevanceScore: entry.relevanceScore,
				urgency: entry.urgency,
				reason: entry.reason,
				...(entry.updatedTag ? { updatedTag: entry.updatedTag } : {}),
			};
			const line = formatLine(item);
			const nextLines = [...packedLines, line];
			const remainingAfter = Math.max(0, st.queue.size - nextLines.length);
			const candidate = renderBlock(nextLines, remainingAfter);
			if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
				packedItems.push(item);
				packedLines.push(line);
			} else if (packedItems.length === 0) {
				const overhead = Buffer.byteLength(renderBlock([""], Math.max(0, st.queue.size - 1)), "utf8");
				const lineBudget = Math.max(80, maxBytes - overhead);
				packedItems.push(item);
				packedLines.push(truncateUtf8(line, lineBudget));
				break;
			} else {
				break;
			}
		}

		if (!packedItems.length) return undefined;

		if (!peek) {
			const seenNow = opts.now ?? Date.now();
			for (const item of packedItems) {
				st.queue.delete(item.postId);
				st.seenPostIds.add(item.postId);
				st.seenAtMs.set(item.postId, seenNow);
				st.seenSeq.set(item.postId, ++this.eventClock);
			}
			st.unreadArrivalsSinceLastNotify = 0;
			// Only clear urgent arrival counter if no unread urgent posts remain.
			let hasRemainingUrgent = false;
			for (const e of st.queue.values()) {
				if (e.urgency === "urgent") {
					hasRemainingUrgent = true;
					break;
				}
			}
			if (!hasRemainingUrgent) st.urgentArrivalsSinceLastNotify = 0;
		}

		const remainingCount = st.queue.size;
		let remainingUrgentCount = 0;
		for (const e of st.queue.values()) {
			if (e.urgency === "urgent") remainingUrgentCount += 1;
		}
		const text = renderBlock(packedLines, remainingCount);
		const bytes = Buffer.byteLength(text, "utf8");

		return {
			agentId,
			items: packedItems,
			postIds: packedItems.map((i) => i.postId),
			remainingCount,
			remainingUrgentCount,
			hasUrgent: packedItems.some((i) => i.urgency === "urgent"),
			text,
			bytes,
		};
	}

	/** MCP `board_feed` pull implementation (generous byte budget for on-demand reading). */
	readFeed(agentId: string, opts: { limit?: number; peek?: boolean; now?: number } = {}): PopFeedResult | undefined {
		return this.pop(agentId, {
			limit: opts.limit ?? DEFAULT_POP_LIMIT,
			maxBytes: DEFAULT_PULL_MAX_BYTES,
			peek: opts.peek === true,
			snippetChars: 360,
			now: opts.now,
		});
	}

	/** Compact 1–2 line interrupt nudge telling the agent relevant updates are queued for `board_feed()`. */
	renderNudge(agentId: string, opts: { maxPreview?: number } = {}): { text: string; bytes: number; count: number; urgentCount: number } | undefined {
		const status = this.peekStatus(agentId);
		if (status.count === 0) return undefined;
		const maxPreview = Math.max(1, Math.min(3, opts.maxPreview ?? 2));
		const previews: string[] = [];
		for (const entry of status.topEntries.slice(0, maxPreview)) {
			const post = this.store.get("posts", entry.postId);
			if (!post) continue;
			const who = this.resolveAuthor(post);
			const short = compactSnippet(post, 72);
			previews.push(`${who} [${post.kind ?? "update"}]: ${short}`);
		}
		const urgLabel = status.urgentCount > 0 ? ` (${status.urgentCount} urgent)` : "";
		const previewPart = previews.length ? ` — top: ${previews.join(" | ")}` : "";
		const text = `[Swarm Feed: ${status.count} relevant unread update${status.count === 1 ? "" : "s"}${urgLabel}${previewPart}. Call board_feed() to read and pop.]`;
		return {
			text,
			bytes: Buffer.byteLength(text, "utf8"),
			count: status.count,
			urgentCount: status.urgentCount,
		};
	}

	/** Minimal 1-line counter appended to free MCP tool calls when relevant posts are waiting. */
	renderPiggybackHint(agentId: string): { text: string; bytes: number; count: number; urgentCount: number } | undefined {
		const status = this.peekStatus(agentId);
		if (status.count === 0) return undefined;
		const urgLabel = status.urgentCount > 0 ? ` (${status.urgentCount} urgent)` : "";
		const text = `[Swarm Feed: ${status.count} relevant unread update${status.count === 1 ? "" : "s"}${urgLabel} — call board_feed() to read]`;
		return {
			text,
			bytes: Buffer.byteLength(text, "utf8"),
			count: status.count,
			urgentCount: status.urgentCount,
		};
	}
}

/**
 * MCP tool `board_feed` exposed exclusively under Arm C (`jev-feed`).
 * Pops and returns the caller's personalized, relevance-ranked unread feed items.
 */
export function feedTool(provider: FeedToolProvider): ToolDefinition {
	return {
		name: "board_feed",
		description:
			"Read and pop your personalized, Jev-curated Swarm Feed of unread posts relevant to your work (ordered by urgency and relevance). Popped items are marked seen so subsequent calls only return new relevant updates. Pass peek=true to inspect without popping, and use board_visit(\"<id>\") for full details.",
		inputSchema: {
			type: "object",
			properties: {
				limit: {
					type: "number",
					minimum: 1,
					maximum: 20,
					description: "Max relevant posts to pop from your feed (default 8)",
				},
				peek: {
					type: "boolean",
					description: "If true, preview queued feed items without popping them (default false)",
				},
			},
		},
		execute(args, ctx) {
			const limit =
				typeof args.limit === "number" && Number.isFinite(args.limit)
					? Math.max(1, Math.min(20, Math.floor(args.limit)))
					: DEFAULT_POP_LIMIT;
			const peek = args.peek === true;
			const res = provider.readFeed(ctx.agentId, { limit, peek });
			if (!res || !res.items.length) {
				return {
					text: "[Swarm Feed: 0 relevant unread updates queued. Use board_search(...) only if you need older board history.]",
					data: {
						returnedPostIds: [],
						poppedCount: 0,
						remainingCount: 0,
						emptyResult: true,
						peek,
					},
				};
			}
			return {
				text: res.text,
				data: {
					// Never set `returnedPostIds` on peek=true so MCP piggyback / event listeners don't mark previewed items seen!
					...(peek ? { previewedPostIds: [...res.postIds] } : { returnedPostIds: [...res.postIds] }),
					poppedCount: peek ? 0 : res.items.length,
					remainingCount: res.remainingCount,
					remainingUrgentCount: res.remainingUrgentCount,
					emptyResult: false,
					peek,
				},
			};
		},
	};
}
