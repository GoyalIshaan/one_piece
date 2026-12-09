import type { AgentRecord, BoardPost, BoardPostKind, Store } from "@one-piece/core";
import { isLegacyDmPost, normalizeChannel, postChannel } from "./board.ts";

export type LedgerEntryCategory = "mention" | "thread_reply" | "global_signal" | "team_update";

export interface AgentLedgerState {
	lastDeliveredSeq: number;
	initialized: boolean;
	readonly seenPostIds: Set<string>;
	readonly participatedThreadIds: Set<string>;
	readonly pendingMentionPostIds: Set<string>;
	lastPushAtMs: number;
	pushesThisTurn: number;
}

export interface LedgerDeltaItem {
	readonly postId: string;
	readonly seq: number;
	readonly category: LedgerEntryCategory;
	readonly channel: string;
	readonly kind: BoardPostKind;
	readonly authorLabel: string;
	readonly snippet: string;
}

export interface LedgerDelta {
	readonly agentId: string;
	readonly items: readonly LedgerDeltaItem[];
	readonly postIds: readonly string[];
	readonly fromCursor: number;
	readonly toCursor: number;
	readonly boardCursor: number;
	readonly droppedOverflowCount: number;
	readonly hasMention: boolean;
	readonly text: string;
	readonly bytes: number;
}

export interface CollectDeltaOptions {
	readonly maxItems?: number;
	readonly maxBytes?: number;
}

export interface BoardNotificationLedgerOptions {
	readonly runId: string;
	readonly store: Store;
	readonly resolveHandle?: (agentId: string) => string | undefined;
}

const HIGH_SIGNAL_KINDS: ReadonlySet<BoardPostKind> = new Set<BoardPostKind>([
	"blocker",
	"discovery",
	"counterexample",
	"dead_end",
	"bound_estimate",
]);

const DEFAULT_MAX_ITEMS = 8;
const DEFAULT_MAX_BYTES = 2_400;
const MAX_SNIPPET_CHARS = 180;

const ACTION_FOOTER =
	'Action: Incorporate relevant updates above without duplicating work. Call board_visit("<id>") only if you need full details, and cite relevant [postId]s in your next board_post(references=[...]).';

function postSeq(post: BoardPost): number {
	return post.seq ?? 0;
}

function isHiddenPost(post: BoardPost): boolean {
	return Boolean(post.supersededBy || post.outdated);
}

function compactSnippet(post: BoardPost, maxChars = MAX_SNIPPET_CHARS): string {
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

/**
 * Pure, deterministic, zero-LLM notification ledger modeled on HuggingFaceSwarms/msgboard.
 * Tracks per-agent contiguous watermarks, deduplicated seenPostIds, participated threads,
 * explicit channel/planner-child visibility, and priority-packed append-only delta rendering.
 */
export class BoardNotificationLedger {
	private readonly runId: string;
	private readonly store: Store;
	private readonly resolveHandle?: (agentId: string) => string | undefined;
	private readonly states = new Map<string, AgentLedgerState>();

	constructor(opts: BoardNotificationLedgerOptions) {
		this.runId = opts.runId;
		this.store = opts.store;
		this.resolveHandle = opts.resolveHandle;
	}

	private ensureState(agentId: string): AgentLedgerState {
		let st = this.states.get(agentId);
		if (!st) {
			st = {
				lastDeliveredSeq: 0,
				initialized: false,
				seenPostIds: new Set<string>(),
				participatedThreadIds: new Set<string>(),
				pendingMentionPostIds: new Set<string>(),
				lastPushAtMs: 0,
				pushesThisTurn: 0,
			};
			this.states.set(agentId, st);
		}
		return st;
	}

	getState(agentId: string): Readonly<AgentLedgerState> {
		return this.ensureState(agentId);
	}

	private allRunPosts(): BoardPost[] {
		const posts = this.store.listBoardPosts
			? this.store.listBoardPosts(this.runId)
			: this.store.list("posts", { runId: this.runId });
		return posts.filter((p) => !isLegacyDmPost(p));
	}

	currentCursor(): number {
		let max = 0;
		for (const p of this.allRunPosts()) {
			const s = postSeq(p);
			if (s > max) max = s;
		}
		return max;
	}

	/**
	 * Initialize an agent's starting watermark once (before its first turn).
	 * Preserves any `@mention` already recorded in `pendingMentionPostIds` during spawn setup.
	 */
	initAgentCursor(agentId: string, initialCursor?: number): number {
		const st = this.ensureState(agentId);
		if (!st.initialized) {
			st.lastDeliveredSeq = initialCursor ?? this.currentCursor();
			st.initialized = true;
		}
		return st.lastDeliveredSeq;
	}

	/** Reset the per-turn live push cap when an outer `handle.runTurn()` begins. */
	resetTurnPushes(agentId: string): void {
		const st = this.ensureState(agentId);
		st.pushesThisTurn = 0;
	}

	/** Record a newly published post (marks author seen, follows thread, queues explicit `@mentions`). */
	recordPost(post: BoardPost): void {
		if (post.runId !== this.runId || isLegacyDmPost(post)) return;
		const authorSt = this.ensureState(post.authorAgentId);
		authorSt.seenPostIds.add(post.id);
		authorSt.participatedThreadIds.add(post.threadId ?? post.id);

		if (post.mentions?.length) {
			for (const recipientId of post.mentions) {
				if (!recipientId || recipientId === post.authorAgentId) continue;
				const recSt = this.ensureState(recipientId);
				if (!recSt.seenPostIds.has(post.id)) {
					recSt.pendingMentionPostIds.add(post.id);
				}
			}
		}
	}

	/** Mark specific post IDs as already seen/delivered to `agentId`. */
	markSeen(agentId: string, postIds: readonly string[]): void {
		if (!postIds.length) return;
		const st = this.ensureState(agentId);
		for (const pid of postIds) {
			if (!pid) continue;
			st.seenPostIds.add(pid);
			st.pendingMentionPostIds.delete(pid);
		}
	}

	private buildVisibleChildContext(
		agent: AgentRecord | undefined,
		allAgents: readonly AgentRecord[],
	): { subtreeIds: Set<string>; channels: Set<string> } {
		const subtreeIds = new Set<string>();
		const channels = new Set<string>();
		if (!agent) return { subtreeIds, channels };
		if (agent.subtreeId) subtreeIds.add(agent.subtreeId);
		const ownChan = normalizeChannel(agent.boardChannel);
		if (ownChan) channels.add(ownChan);

		if (agent.role === "planner" || agent.role === "root") {
			const ownSub = agent.subtreeId;
			for (const other of allAgents) {
				if (other.id === agent.id) continue;
				const isDirectChild = other.parentAgentId === agent.id;
				const isDescendantSubtree = Boolean(
					ownSub && ownSub !== "root" && other.subtreeId && other.subtreeId.startsWith(`${ownSub}/`),
				);
				if (isDirectChild || isDescendantSubtree) {
					if (other.subtreeId) subtreeIds.add(other.subtreeId);
					const ch = normalizeChannel(other.boardChannel);
					if (ch) channels.add(ch);
				}
			}
		}
		return { subtreeIds, channels };
	}

	private isVisibleToAgent(
		post: BoardPost,
		agentId: string,
		st: AgentLedgerState,
		visibleSubtrees: ReadonlySet<string>,
		visibleChannels: ReadonlySet<string>,
	): boolean {
		if (post.mentions?.includes(agentId) || st.pendingMentionPostIds.has(post.id)) return true;
		const threadRoot = post.threadId ?? post.id;
		if (st.participatedThreadIds.has(threadRoot)) return true;
		const chan = postChannel(post);
		if (chan === "swarm" || (post.visibility ?? "global") === "global") return true;
		if (post.subtreeId && visibleSubtrees.has(post.subtreeId)) return true;
		if (visibleChannels.has(chan)) return true;
		return false;
	}

	private collectCandidates(agentId: string): {
		st: AgentLedgerState;
		boardCursor: number;
		candidates: Array<{ post: BoardPost; priority: number; category: LedgerEntryCategory }>;
	} {
		const st = this.ensureState(agentId);
		const allPosts = this.allRunPosts();
		let boardCursor = 0;
		for (const p of allPosts) {
			const s = postSeq(p);
			if (s > boardCursor) boardCursor = s;
		}
		const agent = this.store.get("agents", agentId);
		const allAgents = agent && (agent.role === "planner" || agent.role === "root")
			? this.store.list("agents", { runId: this.runId })
			: [];
		const { subtreeIds, channels } = this.buildVisibleChildContext(agent, allAgents);

		const candidates: Array<{ post: BoardPost; priority: number; category: LedgerEntryCategory }> = [];
		for (const post of allPosts) {
			if (isHiddenPost(post)) continue;
			if (post.authorAgentId === agentId) continue;
			if (st.seenPostIds.has(post.id)) continue;
			const isPendingMention = st.pendingMentionPostIds.has(post.id);
			if (!isPendingMention && postSeq(post) <= st.lastDeliveredSeq) continue;
			if (!this.isVisibleToAgent(post, agentId, st, subtreeIds, channels)) continue;

			const isMention = Boolean(post.mentions?.includes(agentId) || isPendingMention);
			const isThreadReply = st.participatedThreadIds.has(post.threadId ?? post.id);
			const chan = postChannel(post);
			const isGlobal = chan === "swarm" || (post.visibility ?? "global") === "global";
			const kind: BoardPostKind = post.kind ?? "update";

			if (isMention) {
				candidates.push({ post, priority: 1, category: "mention" });
			} else if (isThreadReply) {
				candidates.push({ post, priority: 2, category: "thread_reply" });
			} else if (isGlobal && HIGH_SIGNAL_KINDS.has(kind)) {
				candidates.push({ post, priority: 3, category: "global_signal" });
			} else if (isGlobal) {
				candidates.push({ post, priority: 4, category: "global_signal" });
			} else {
				candidates.push({ post, priority: 5, category: "team_update" });
			}
		}

		return { st, boardCursor, candidates };
	}

	peekUnreadStatus(agentId: string): { hasUnread: boolean; hasMention: boolean; count: number } {
		const { candidates } = this.collectCandidates(agentId);
		return {
			hasUnread: candidates.length > 0,
			hasMention: candidates.some((c) => c.category === "mention"),
			count: candidates.length,
		};
	}

	hasUnread(agentId: string): boolean {
		return this.peekUnreadStatus(agentId).hasUnread;
	}

	collectDelta(agentId: string, opts: CollectDeltaOptions = {}): LedgerDelta | undefined {
		const maxItems = Math.max(1, Math.floor(opts.maxItems ?? DEFAULT_MAX_ITEMS));
		const maxBytes = Math.max(256, Math.floor(opts.maxBytes ?? DEFAULT_MAX_BYTES));
		const { st, boardCursor, candidates } = this.collectCandidates(agentId);
		if (!candidates.length) return undefined;

		const fromCursor = st.lastDeliveredSeq;
		const sorted = [...candidates].sort((a, b) => {
			if (a.priority !== b.priority) return a.priority - b.priority;
			return postSeq(a.post) - postSeq(b.post);
		});

		const resolveAuthor = (post: BoardPost): string => {
			const h = post.authorHandle ?? this.resolveHandle?.(post.authorAgentId) ?? this.store.get("agents", post.authorAgentId)?.handle;
			return h ? `@${h}` : post.authorAgentId;
		};

		const formatLine = (item: LedgerDeltaItem): string => {
			const tagPrefix =
				item.category === "mention"
					? "@mention · "
					: item.category === "thread_reply"
						? "thread reply · "
						: "";
			const mentionHint = item.category === "mention" ? ` — call board_visit("${item.postId}") for full details.` : "";
			return `- [${item.postId}] (${tagPrefix}#${item.channel} · ${item.kind} · ${item.authorLabel} · seq=${item.seq}): ${item.snippet}${mentionHint}`;
		};

		const makeHeader = (count: number, cursor: number): string =>
			`[Swarm Ledger Update · ${count} unread · cursor=${cursor}]`;

		const makeOverflowLine = (overflowCount: number): string =>
			overflowCount > 0
				? `(+${overflowCount} more unread post${overflowCount === 1 ? "" : "s"} — call board_search(after=${fromCursor}) if needed)`
				: "";

		const packedItems: LedgerDeltaItem[] = [];
		const packedLines: string[] = [];

		// Reserve worst-case space for header, overflow line, and footer when deciding if each entry fits.
		const renderBlock = (lines: readonly string[], overflowCount: number, cursor: number): string => {
			const parts = [makeHeader(lines.length, cursor), ...lines];
			if (overflowCount > 0) parts.push(makeOverflowLine(overflowCount));
			parts.push(ACTION_FOOTER);
			return parts.join("\n");
		};

		for (const cand of sorted) {
			if (packedItems.length >= maxItems) break;
			const item: LedgerDeltaItem = {
				postId: cand.post.id,
				seq: postSeq(cand.post),
				category: cand.category,
				channel: postChannel(cand.post),
				kind: cand.post.kind ?? "update",
				authorLabel: resolveAuthor(cand.post),
				snippet: compactSnippet(cand.post),
			};
			const nextLines = [...packedLines, formatLine(item)];
			const remainingAfter = Math.max(0, sorted.length - nextLines.length);
			const candidateBlock = renderBlock(nextLines, remainingAfter, boardCursor);
			if (Buffer.byteLength(candidateBlock, "utf8") <= maxBytes) {
				packedItems.push(item);
				packedLines.push(formatLine(item));
			} else if (packedItems.length === 0) {
				// Always guarantee at least 1 entry fits by trimming its snippet within budget.
				const overhead = Buffer.byteLength(renderBlock([""], Math.max(0, sorted.length - 1), boardCursor), "utf8");
				const lineBudget = Math.max(80, maxBytes - overhead);
				const trimmedLine = truncateUtf8(formatLine(item), lineBudget);
				packedItems.push(item);
				packedLines.push(trimmedLine);
				break;
			} else {
				break;
			}
		}

		const droppedOverflowCount = Math.max(0, sorted.length - packedItems.length);
		const packedIdSet = new Set(packedItems.map((i) => i.postId));

		// Compute contiguous watermark: only advance `toCursor` past seqs where EVERY visible
		// unread candidate <= seq is now delivered or already seen (zero silent drops!).
		let toCursor = fromCursor;
		const bySeq = [...candidates]
			.filter((c) => postSeq(c.post) > fromCursor)
			.sort((a, b) => postSeq(a.post) - postSeq(b.post));
		let blockedByUnpacked = false;
		for (const c of bySeq) {
			if (packedIdSet.has(c.post.id) || st.seenPostIds.has(c.post.id)) {
				toCursor = Math.max(toCursor, postSeq(c.post));
			} else {
				blockedByUnpacked = true;
				break;
			}
		}
		if (!blockedByUnpacked && droppedOverflowCount === 0) {
			toCursor = Math.max(toCursor, boardCursor);
		}

		const text = renderBlock(packedLines, droppedOverflowCount, toCursor);
		const bytes = Buffer.byteLength(text, "utf8");

		return {
			agentId,
			items: packedItems,
			postIds: packedItems.map((i) => i.postId),
			fromCursor,
			toCursor,
			boardCursor,
			droppedOverflowCount,
			hasMention: packedItems.some((i) => i.category === "mention"),
			text,
			bytes,
		};
	}

	commitDelivered(
		agentId: string,
		delta: LedgerDelta,
		opts: { countAsLivePush?: boolean; now?: number } = {},
	): void {
		const st = this.ensureState(agentId);
		for (const pid of delta.postIds) {
			st.seenPostIds.add(pid);
			st.pendingMentionPostIds.delete(pid);
		}
		if (delta.toCursor > st.lastDeliveredSeq) {
			st.lastDeliveredSeq = delta.toCursor;
		}
		st.lastPushAtMs = opts.now ?? Date.now();
		if (opts.countAsLivePush !== false) {
			st.pushesThisTurn += 1;
		}
	}
}
