import {
	type TaskLeaseClaimOutcome,
	transitionClaimTask,
	transitionReleaseTask,
	transitionRenewTask,
} from "./state-machines.ts";
import type {
	AgentRecord,
	ArtifactRecord,
	BoardPost,
	BoardReactionKind,
	DirectMessage,
	Finding,
	Job,
	ProviderQuotaRecord,
	Report,
	Run,
	RunControlCommandRecord,
	TaskRecord,
	TaskStatus,
} from "./types.ts";

/** Canonical append-only event record. Every state transition is persisted before dispatch. */
export interface HarnessEvent {
	seq: number;
	ts: number;
	runId: string;
	type: string;
	nodeId?: string;
	causalParents?: string[];
	idempotencyKey?: string;
	data: Record<string, unknown>;
}

export interface Documents {
	runs: Run;
	agents: AgentRecord;
	tasks: TaskRecord;
	posts: BoardPost;
	dms: DirectMessage;
	artifacts: ArtifactRecord;
	findings: Finding;
	jobs: Job;
	quotas: ProviderQuotaRecord;
	reports: Report;
	job_cache: { id: string; runId: string; jobId: string };
	control_commands: RunControlCommandRecord;
}

export type Collection = keyof Documents;

export interface EventQuery {
	afterSeq?: number;
	limit?: number;
	types?: string[];
	nodeId?: string;
}

export type LeaseClaimResult = TaskLeaseClaimOutcome;

export interface BoardPostLabelUpdate {
	set?: Record<string, string>;
	unset?: readonly string[];
	ifMatch?: Record<string, string | null>;
}

export type BoardPostLabelResult =
	| { readonly ok: true; readonly post: BoardPost; readonly reason?: never; readonly currentLabels?: never }
	| { readonly ok: false; readonly reason: "not_found"; readonly post?: never; readonly currentLabels?: never }
	| { readonly ok: false; readonly reason: "conflict"; readonly currentLabels: Record<string, string>; readonly post?: never };

export function applyBoardPostLabels(post: BoardPost | undefined, update: BoardPostLabelUpdate): BoardPostLabelResult {
	if (!post) return { ok: false, reason: "not_found" };
	const current = { ...(post.labels ?? {}) };
	if (update.ifMatch) {
		for (const [k, expected] of Object.entries(update.ifMatch)) {
			const actual = Object.prototype.hasOwnProperty.call(current, k) ? current[k]! : null;
			if (actual !== expected) {
				return { ok: false, reason: "conflict", currentLabels: current };
			}
		}
	}
	if (update.unset) {
		for (const k of update.unset) delete current[k];
	}
	if (update.set) {
		for (const [k, v] of Object.entries(update.set)) current[k] = v;
	}
	const next: BoardPost = {
		...post,
		labels: Object.keys(current).length ? current : undefined,
	};
	return { ok: true, post: next };
}

export interface BoardPostReactionUpdate {
	actorId: string;
	reaction: BoardReactionKind;
	remove?: boolean;
	/** Allow external/human actors to react even if actorId is not an agent. Self-reactions are always rejected. */
	allowSelf?: boolean;
}

export type BoardPostReactionResult =
	| { readonly ok: true; readonly post: BoardPost; readonly changed: boolean; readonly reason?: never }
	| { readonly ok: false; readonly reason: "not_found" | "self_reaction"; readonly post?: never; readonly changed?: never };

export function applyBoardPostReaction(post: BoardPost | undefined, update: BoardPostReactionUpdate): BoardPostReactionResult {
	if (!post) return { ok: false, reason: "not_found" };
	if (!update.allowSelf && post.authorAgentId === update.actorId) {
		return { ok: false, reason: "self_reaction" };
	}
	const current: Partial<Record<BoardReactionKind, string[]>> = {};
	if (post.reactions) {
		for (const [k, list] of Object.entries(post.reactions)) {
			if (Array.isArray(list) && list.length) {
				current[k as BoardReactionKind] = [...list];
			}
		}
	}
	const list = current[update.reaction] ?? [];
	const idx = list.indexOf(update.actorId);
	let changed = false;
	if (update.remove) {
		if (idx >= 0) {
			list.splice(idx, 1);
			changed = true;
		}
		if (list.length > 0) current[update.reaction] = list;
		else delete current[update.reaction];
	} else {
		if (idx < 0) {
			list.push(update.actorId);
			changed = true;
		}
		current[update.reaction] = list;
	}
	const next: BoardPost = {
		...post,
		reactions: Object.keys(current).length ? current : undefined,
	};
	return { ok: true, post: next, changed };
}

export interface Store {
	appendEvent(event: Omit<HarnessEvent, "seq">): number;
	events(runId: string, query?: EventQuery): HarnessEvent[];
	put<K extends Collection>(collection: K, doc: Documents[NoInfer<K>]): void;
	get<K extends Collection>(collection: K, id: string): Documents[K] | undefined;
	list<K extends Collection>(collection: K, filter?: { runId?: string }): Documents[K][];
	listBoardPosts?(runId: string, board?: string, cites?: string): BoardPost[];
	findBoardPostByIdempotencyKey?(runId: string, idempotencyKey: string): BoardPost | undefined;
	updateBoardPostLabels?(postId: string, update: BoardPostLabelUpdate): BoardPostLabelResult;
	updateBoardPostReaction?(postId: string, update: BoardPostReactionUpdate): BoardPostReactionResult;
	listDirectMessages?(runId: string, opts?: { participantAgentId?: string; conversationKey?: string }): DirectMessage[];
	markDirectMessagesRead?(dmIds: readonly string[], readerAgentId: string): number;
	/** Atomically acquire or reclaim an expired lease on a task, bumping its fencingToken. */
	claimTaskLease(runId: string, taskId: string, agentId: string, ttlMs: number, now?: number): LeaseClaimResult;
	renewTaskLease(taskId: string, agentId: string, fencingToken: number, ttlMs: number, now?: number): boolean;
	releaseTaskLease(
		taskId: string,
		agentId: string,
		fencingToken: number,
		nextStatus: Exclude<TaskStatus, "claimed">,
		update?: { result?: string; artifactIds?: string[]; findingId?: string },
		now?: number,
	): boolean;
	lastSeq?(runId: string): number;
	close(): void;
}

/** In-memory store for deterministic tests and dry runs. */
export class MemoryStore implements Store {
	private seq = 0;
	private readonly log: HarnessEvent[] = [];
	private readonly idempotencyKeys = new Map<string, number>();
	private readonly docs = new Map<Collection, Map<string, unknown>>();

	appendEvent(event: Omit<HarnessEvent, "seq">): number {
		if (event.idempotencyKey) {
			const key = `${event.runId}:${event.idempotencyKey}`;
			const existing = this.idempotencyKeys.get(key);
			if (existing !== undefined) return existing;
			this.seq += 1;
			this.idempotencyKeys.set(key, this.seq);
			this.log.push({ ...structuredClone(event), seq: this.seq });
			return this.seq;
		}
		this.seq += 1;
		this.log.push({ ...structuredClone(event), seq: this.seq });
		return this.seq;
	}

	events(runId: string, query: EventQuery = {}): HarnessEvent[] {
		let out = this.log.filter((e) => e.runId === runId && e.seq > (query.afterSeq ?? 0));
		if (query.types?.length) out = out.filter((e) => query.types!.includes(e.type));
		if (query.nodeId) out = out.filter((e) => e.nodeId === query.nodeId);
		return structuredClone(query.limit ? out.slice(0, query.limit) : out);
	}

	put<K extends Collection>(collection: K, doc: Documents[NoInfer<K>]): void {
		let map = this.docs.get(collection);
		if (!map) {
			map = new Map();
			this.docs.set(collection, map);
		}
		map.set(doc.id, structuredClone(doc));
	}

	get<K extends Collection>(collection: K, id: string): Documents[K] | undefined {
		const value = this.docs.get(collection)?.get(id);
		return value === undefined ? undefined : (structuredClone(value) as Documents[K]);
	}

	list<K extends Collection>(collection: K, filter: { runId?: string } = {}): Documents[K][] {
		const values = [...(this.docs.get(collection)?.values() ?? [])] as Array<Documents[K] & { runId?: string }>;
		const filtered = filter.runId ? values.filter((v) => v.runId === filter.runId) : values;
		return filtered.map((v) => structuredClone(v) as Documents[K]);
	}

	listBoardPosts(runId: string, board?: string, cites?: string): BoardPost[] {
		return this.list("posts", { runId }).filter((post) => {
			if (board && (post.board ?? "swarm") !== board) return false;
			if (cites && !post.references?.some((ref) => ref.postId === cites)) return false;
			return true;
		});
	}

	findBoardPostByIdempotencyKey(runId: string, idempotencyKey: string): BoardPost | undefined {
		return this.list("posts", { runId }).find((post) => post.idempotencyKey === idempotencyKey);
	}

	updateBoardPostLabels(postId: string, update: BoardPostLabelUpdate): BoardPostLabelResult {
		const res = applyBoardPostLabels(this.get("posts", postId), update);
		if (res.ok) this.put("posts", res.post);
		return res;
	}

	updateBoardPostReaction(postId: string, update: BoardPostReactionUpdate): BoardPostReactionResult {
		const res = applyBoardPostReaction(this.get("posts", postId), update);
		if (res.ok && res.changed) this.put("posts", res.post);
		return res;
	}

	listDirectMessages(runId: string, opts: { participantAgentId?: string; conversationKey?: string } = {}): DirectMessage[] {
		return this.list("dms", { runId })
			.filter((dm) => {
				if (opts.conversationKey && dm.conversationKey !== opts.conversationKey) return false;
				if (
					opts.participantAgentId &&
					dm.fromAgentId !== opts.participantAgentId &&
					!dm.toAgentIds.includes(opts.participantAgentId)
				) {
					return false;
				}
				return true;
			})
			.sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
	}

	markDirectMessagesRead(dmIds: readonly string[], readerAgentId: string): number {
		let updatedCount = 0;
		for (const id of dmIds) {
			const dm = this.get("dms", id);
			if (!dm) continue;
			if (dm.fromAgentId === readerAgentId) continue;
			if (dm.readBy?.includes(readerAgentId)) continue;
			const next: DirectMessage = {
				...dm,
				readBy: [...(dm.readBy ?? []), readerAgentId],
			};
			this.put("dms", next);
			updatedCount += 1;
		}
		return updatedCount;
	}

	claimTaskLease(runId: string, taskId: string, agentId: string, ttlMs: number, now = Date.now()): LeaseClaimResult {
		const outcome = transitionClaimTask(this.get("tasks", taskId), runId, taskId, agentId, ttlMs, now);
		if (outcome.claimed) this.put("tasks", outcome.task);
		return outcome;
	}

	renewTaskLease(taskId: string, agentId: string, fencingToken: number, ttlMs: number, now = Date.now()): boolean {
		const next = transitionRenewTask(this.get("tasks", taskId), agentId, fencingToken, ttlMs, now);
		if (!next) return false;
		this.put("tasks", next);
		return true;
	}

	releaseTaskLease(
		taskId: string,
		agentId: string,
		fencingToken: number,
		nextStatus: Exclude<TaskStatus, "claimed">,
		update: { result?: string; artifactIds?: string[]; findingId?: string } = {},
		now = Date.now(),
	): boolean {
		const next = transitionReleaseTask(this.get("tasks", taskId), agentId, fencingToken, nextStatus, update, now);
		if (!next) return false;
		this.put("tasks", next);
		return true;
	}

	lastSeq(runId: string): number {
		let max = 0;
		for (const event of this.log) if (event.runId === runId && event.seq > max) max = event.seq;
		return max;
	}

	close(): void {}
}
