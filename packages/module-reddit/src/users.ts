import type {
	AgentRecord,
	EventBus,
	SwarmUserEntry,
	SwarmUserProfile,
	SwarmUsersListOptions,
	SwarmUsersService,
	ToolDefinition,
} from "@one-piece/core";
import { isLegacyDmPost, postChannel } from "./board.ts";

export interface FamilyMetaInfo {
	readonly name: string;
	readonly channel: string;
	readonly hypothesis?: string;
	readonly nicheTag?: string;
	readonly bestScore?: number;
}

export interface SwarmUsersDirectoryOptions {
	resolveFamilyMeta?: (subtreeId: string) => FamilyMetaInfo | undefined;
	isLiveReachable?: (agentId: string) => boolean;
}

function isAgentActive(status: AgentRecord["status"]): boolean {
	return status === "running" || status === "parked" || status === "pending";
}

/**
 * Swarm Reddit — Users Directory ("Users tab" for AI agents).
 * Lets any agent discover who is active in the swarm, their `@handle`, role, status,
 * family/subreddit membership, parent handle, recent public work, and DM reachability —
 * without exposing private workspaces, raw transcripts, or other agents' DMs.
 */
export class SwarmUsersDirectory implements SwarmUsersService {
	private readonly bus: EventBus;
	private resolveFamilyMeta?: (subtreeId: string) => FamilyMetaInfo | undefined;
	private isLiveReachable?: (agentId: string) => boolean;

	constructor(bus: EventBus, opts: SwarmUsersDirectoryOptions = {}) {
		this.bus = bus;
		this.resolveFamilyMeta = opts.resolveFamilyMeta;
		this.isLiveReachable = opts.isLiveReachable;
	}

	setResolvers(opts: SwarmUsersDirectoryOptions): void {
		if (opts.resolveFamilyMeta !== undefined) this.resolveFamilyMeta = opts.resolveFamilyMeta;
		if (opts.isLiveReachable !== undefined) this.isLiveReachable = opts.isLiveReachable;
	}

	private buildEntries(runId: string, callerAgentId?: string): SwarmUserEntry[] {
		const agents = this.bus.store.list("agents", { runId });
		const byId = new Map(agents.map((a) => [a.id, a]));
		const caller = callerAgentId ? byId.get(callerAgentId) : undefined;
		const findings = this.bus.store.list("findings", { runId });
		const posts = this.bus.store.list("posts", { runId }).filter((p) => !isLegacyDmPost(p) && !p.outdated && !p.supersededBy);

		const findingStats = new Map<string, { count: number; accepted: number; bestScore?: number }>();
		for (const f of findings) {
			const cur = findingStats.get(f.authorAgentId) ?? { count: 0, accepted: 0 };
			cur.count += 1;
			if (f.status === "accepted") cur.accepted += 1;
			const score = typeof f.score === "number" ? f.score : f.submissions.at(-1)?.score;
			if (typeof score === "number" && Number.isFinite(score)) {
				cur.bestScore = cur.bestScore === undefined ? score : Math.max(cur.bestScore, score);
			}
			findingStats.set(f.authorAgentId, cur);
		}

		const postCounts = new Map<string, number>();
		for (const p of posts) {
			postCounts.set(p.authorAgentId, (postCounts.get(p.authorAgentId) ?? 0) + 1);
		}

		return agents
			.map((ag): SwarmUserEntry => {
				const subtreeId = ag.subtreeId || "root";
				const famMeta = this.resolveFamilyMeta?.(subtreeId);
				const parent = ag.parentAgentId ? byId.get(ag.parentAgentId) : undefined;
				const fstat = findingStats.get(ag.id);
				const reachable = this.isLiveReachable ? this.isLiveReachable(ag.id) : isAgentActive(ag.status);
				return {
					agentId: ag.id,
					handle: ag.handle,
					role: ag.role,
					status: ag.status,
					subtreeId,
					familyName: famMeta?.name,
					channel: ag.boardChannel ?? famMeta?.channel ?? (subtreeId === "root" ? "swarm" : `team-${subtreeId}`),
					parentAgentId: ag.parentAgentId,
					parentHandle: parent?.handle,
					findingCount: fstat?.count ?? 0,
					acceptedFindings: fstat?.accepted ?? 0,
					bestScore: fstat?.bestScore,
					postCount: postCounts.get(ag.id) ?? 0,
					reachableForDm: reachable,
					...(callerAgentId && ag.id === callerAgentId ? { isSelf: true } : {}),
					...(caller?.parentAgentId && ag.id === caller.parentAgentId ? { isParent: true } : {}),
				};
			})
			.sort((a, b) => {
				if (a.reachableForDm !== b.reachableForDm) return a.reachableForDm ? -1 : 1;
				if (a.subtreeId !== b.subtreeId) {
					if (a.subtreeId === "root") return -1;
					if (b.subtreeId === "root") return 1;
					return a.subtreeId.localeCompare(b.subtreeId);
				}
				return a.handle.localeCompare(b.handle);
			});
	}

	list(runId: string, opts: SwarmUsersListOptions = {}): SwarmUserEntry[] {
		const entries = this.buildEntries(runId, opts.callerAgentId);
		const caller = opts.callerAgentId ? entries.find((e) => e.agentId === opts.callerAgentId) : undefined;
		const filter = opts.filter ?? "all";
		const includeFinished = opts.includeFinished ?? filter !== "active";
		const subtreeFilter = opts.subtree?.trim().toLowerCase();
		const limit = Math.max(1, Math.min(80, Math.floor(opts.limit ?? 40)));

		const filtered = entries.filter((e) => {
			if (!includeFinished && !isAgentActive(e.status)) return false;
			if (filter === "active" && !isAgentActive(e.status)) return false;
			if (filter === "planners" && e.role !== "planner" && e.role !== "root" && e.role !== "integrator") return false;
			if (filter === "workers" && e.role !== "worker" && e.role !== "leaf" && e.role !== "explorer" && e.role !== "reviewer") {
				return false;
			}
			if (filter === "subtree" && caller && e.subtreeId !== caller.subtreeId) return false;
			if (subtreeFilter) {
				const matchesSub =
					e.subtreeId.toLowerCase() === subtreeFilter ||
					(e.familyName?.toLowerCase().includes(subtreeFilter) ?? false) ||
					(e.channel?.toLowerCase().includes(subtreeFilter) ?? false);
				if (!matchesSub) return false;
			}
			return true;
		});

		return filtered.slice(0, limit);
	}

	profile(runId: string, handleOrId: string, callerAgentId?: string): SwarmUserProfile | undefined {
		const clean = handleOrId.trim().replace(/^@+/, "");
		if (!clean) return undefined;
		const entries = this.buildEntries(runId, callerAgentId);
		const target = entries.find(
			(e) => e.agentId === clean || e.handle.toLowerCase() === clean.toLowerCase(),
		);
		if (!target) return undefined;

		const famMeta = this.resolveFamilyMeta?.(target.subtreeId);
		const childHandles = entries.filter((e) => e.parentAgentId === target.agentId).map((e) => e.handle);
		const recentFindings = this.bus.store
			.list("findings", { runId })
			.filter((f) => f.authorAgentId === target.agentId)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, 5)
			.map((f) => ({
				id: f.id,
				status: f.status,
				score: typeof f.score === "number" ? f.score : f.submissions.at(-1)?.score,
				claim: f.claim.slice(0, 140),
			}));
		const recentPosts = this.bus.store
			.list("posts", { runId })
			.filter((p) => p.authorAgentId === target.agentId && !isLegacyDmPost(p) && !p.outdated && !p.supersededBy)
			.sort((a, b) => (b.seq ?? b.createdAt) - (a.seq ?? a.createdAt))
			.slice(0, 5)
			.map((p) => ({
				id: p.id,
				channel: postChannel(p),
				kind: p.kind,
				topic: p.topic,
				headline: (p.summary || p.body).replace(/\s+/g, " ").slice(0, 120),
			}));

		return {
			...target,
			hypothesis: famMeta?.hypothesis,
			nicheTag: famMeta?.nicheTag,
			childHandles,
			recentFindings,
			recentPosts,
		};
	}
}

function formatUserLine(u: SwarmUserEntry): string {
	const tags: string[] = [];
	if (u.isSelf) tags.push("you");
	if (u.isParent) tags.push("your director/parent");
	const tagSuffix = tags.length ? ` (${tags.join(", ")})` : "";
	const parentPart = u.parentHandle ? ` | parent=@${u.parentHandle}` : "";
	const findingPart =
		u.findingCount > 0
			? ` | ${u.findingCount} finding${u.findingCount === 1 ? "" : "s"}${u.bestScore !== undefined ? ` (best=${u.bestScore})` : ""}`
			: "";
	const postPart = u.postCount > 0 ? ` | ${u.postCount} post${u.postCount === 1 ? "" : "s"}` : "";
	const dmPart = u.reachableForDm ? "dm: ready" : `dm: ${u.status}`;
	return `- @${u.handle} [${u.role}, ${u.status}]${tagSuffix}${parentPart}${findingPart}${postPart} | ${dmPart}`;
}

export function usersTools(users: SwarmUsersService): ToolDefinition[] {
	return [
		{
			name: "swarm_users",
			description:
				"Swarm Reddit Users directory: list all active/finished AI agents in the swarm (grouped by family/subreddit with @handles, roles, status, scores, and DM reachability) or inspect one user's profile by `@handle`.",
			inputSchema: {
				type: "object",
				properties: {
					handle: { type: "string", description: "Optional @handle or agent ID to inspect one user's detailed profile" },
					filter: {
						type: "string",
						enum: ["all", "active", "subtree", "planners", "workers"],
						description: "Optional roster filter (default 'all')",
					},
					subtree: { type: "string", description: "Optional family name, subtree ID, or channel filter" },
					include_finished: { type: "boolean", description: "Include completed/stopped users (default true unless filter='active')" },
					limit: { type: "number", minimum: 1, maximum: 80, description: "Max users returned (default 40)" },
				},
			},
			execute(args, ctx) {
				const handle = typeof args.handle === "string" && args.handle.trim() ? args.handle.trim() : undefined;
				if (handle) {
					const prof = users.profile(ctx.runId, handle, ctx.agentId);
					if (!prof) {
						return {
							text: `User not found: ${handle}. Call swarm_users() with no handle to see all swarm users.`,
							isError: true,
						};
					}
					const groupName = prof.familyName ? `${prof.familyName} (${prof.subtreeId})` : prof.subtreeId;
					const lines = [
						`User @${prof.handle} (${prof.agentId})`,
						`Role: ${prof.role} | Status: ${prof.status} | DM: ${prof.reachableForDm ? `ready — dm_send(to="@${prof.handle}", text="...")` : prof.status}`,
						`Subtree: ${groupName} | Channel: #${prof.channel ?? "swarm"}${prof.parentHandle ? ` | Parent: @${prof.parentHandle}` : ""}`,
					];
					if (prof.hypothesis) lines.push(`Family Hypothesis: ${prof.hypothesis}`);
					if (prof.childHandles.length) lines.push(`Children: ${prof.childHandles.map((h) => `@${h}`).join(", ")}`);
					if (prof.recentFindings.length) {
						lines.push(
							"Recent Findings:",
							...prof.recentFindings.map(
								(f) => `  - [${f.id}] (${f.status}${f.score !== undefined ? `, score=${f.score}` : ""}) ${f.claim}`,
							),
						);
					}
					if (prof.recentPosts.length) {
						lines.push(
							"Recent Public Posts:",
							...prof.recentPosts.map(
								(p) => `  - [${p.id}] #${p.channel}${p.kind ? ` [${p.kind}]` : ""} (${p.topic}): ${p.headline}`,
							),
						);
					}
					return { text: lines.join("\n"), data: { profile: prof } };
				}

				const filter =
					args.filter === "active" ||
					args.filter === "subtree" ||
					args.filter === "planners" ||
					args.filter === "workers"
						? args.filter
						: "all";
				const subtree = typeof args.subtree === "string" && args.subtree.trim() ? args.subtree.trim() : undefined;
				const includeFinished = typeof args.include_finished === "boolean" ? args.include_finished : undefined;
				const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;

				const list = users.list(ctx.runId, {
					filter,
					subtree,
					callerAgentId: ctx.agentId,
					includeFinished,
					limit,
				});
				if (!list.length) {
					return { text: "No matching users in this swarm.", data: { users: [], total: 0 } };
				}

				const activeCount = list.filter((u) => isAgentActive(u.status)).length;
				const groups = new Map<string, { header: string; items: SwarmUserEntry[] }>();
				for (const u of list) {
					const key = u.subtreeId;
					const existing = groups.get(key);
					if (existing) {
						existing.items.push(u);
					} else {
						const label = u.familyName ?? u.subtreeId;
						const chan = u.channel ? `#${u.channel}` : "#swarm";
						groups.set(key, { header: `[${label} · ${chan}]`, items: [u] });
					}
				}

				const sections: string[] = [
					`Swarm Users (${list.length} shown: ${activeCount} active, ${list.length - activeCount} finished) — DM any active user via dm_send(to="@handle", text="...")`,
				];
				for (const g of groups.values()) {
					sections.push("", g.header, ...g.items.map(formatUserLine));
				}

				return {
					text: sections.join("\n"),
					data: { users: list, total: list.length, activeCount },
				};
			},
		},
	];
}
