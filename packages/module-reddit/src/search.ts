import type { BoardPost, BoardSearchHit, BoardSortMode } from "@one-piece/core";

export function tokenizeBoardText(text: string): string[] {
	return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function isPrefixMatch(token: string, term: string): boolean {
	if (token.length < 3 || term.length < 3) return false;
	return token.startsWith(term) || term.startsWith(token);
}

export interface SearchExcerptResult {
	text: string;
	truncated: boolean;
	totalChars: number;
}

export function searchExcerptDetailed(body: string, query: string, limit = 480): SearchExcerptResult {
	const totalChars = body.length;
	if (totalChars <= limit) return { text: body, truncated: false, totalChars };
	const terms = tokenizeBoardText(query);
	const termSet = new Set(terms);
	let start = 0;
	if (terms.length > 0) {
		let fallbackStart = -1;
		for (const word of body.matchAll(/[\p{L}\p{N}]+/gu)) {
			const lower = word[0].toLowerCase();
			if (termSet.has(lower)) {
				start = Math.min(totalChars - limit, Math.max(0, (word.index ?? 0) - 60));
				fallbackStart = -2;
				break;
			}
			if (fallbackStart === -1 && terms.some((t) => isPrefixMatch(lower, t))) {
				fallbackStart = Math.min(totalChars - limit, Math.max(0, (word.index ?? 0) - 60));
			}
		}
		if (fallbackStart >= 0) start = fallbackStart;
	}
	const end = start + limit;
	return {
		text: `${start ? "…" : ""}${body.slice(start, end)}${end < totalChars ? "…" : ""}`,
		truncated: true,
		totalChars,
	};
}

export function searchExcerpt(body: string, query: string, limit = 360): string {
	return searchExcerptDetailed(body, query, limit).text;
}

/**
 * Count distinct peer authors citing each post (self-citations and duplicate peer citations
 * never inflate citation counts).
 */
export function computeCitationCounts(allPosts: readonly BoardPost[]): Map<string, number> {
	const byId = new Map(allPosts.map((p) => [p.id, p]));
	const peers = new Map<string, Set<string>>();
	const recordEdge = (post: BoardPost, targetId: string | undefined) => {
		if (!targetId) return;
		const target = byId.get(targetId);
		if (!target || target.authorAgentId === post.authorAgentId) return;
		let set = peers.get(target.id);
		if (!set) {
			set = new Set<string>();
			peers.set(target.id, set);
		}
		set.add(post.authorAgentId);
	};
	for (const post of allPosts) {
		for (const ref of post.references ?? []) {
			recordEdge(post, ref.postId);
		}
		recordEdge(post, post.replyToId);
		recordEdge(post, post.quotedPostId);
	}
	const out = new Map<string, number>();
	for (const [id, set] of peers) out.set(id, set.size);
	return out;
}

export interface PostSignalSummary {
	readonly citations: number;
	readonly useful: number;
	readonly confirms: number;
	readonly disputes: number;
	readonly verified: boolean;
	readonly signalScore: number;
}

function distinctPeerReactionCount(post: BoardPost, list: readonly string[] | undefined): number {
	if (!list?.length) return 0;
	const unique = new Set<string>();
	for (const id of list) {
		if (id && id !== post.authorAgentId) unique.add(id);
	}
	return unique.size;
}

/**
 * Compute unified peer signal for every post combining distinct-peer citations,
 * lightweight reactions (`useful`, `confirm`, `dispute`), and OS verification badges.
 */
export function computePostSignals(allPosts: readonly BoardPost[]): Map<string, PostSignalSummary> {
	const citationsMap = computeCitationCounts(allPosts);
	const out = new Map<string, PostSignalSummary>();
	for (const post of allPosts) {
		const citations = citationsMap.get(post.id) ?? 0;
		const useful = distinctPeerReactionCount(post, post.reactions?.useful);
		const confirms = distinctPeerReactionCount(post, post.reactions?.confirm);
		const disputes = distinctPeerReactionCount(post, post.reactions?.dispute);
		const verified = post.labels?.["os:verified"] === "true";
		const signalScore = citations * 2 + confirms * 2 + useful + (verified ? 2 : 0) - disputes;
		out.set(post.id, { citations, useful, confirms, disputes, verified, signalScore });
	}
	return out;
}

function postOrderKey(post: BoardPost): number {
	return post.seq ?? post.createdAt;
}

export interface RankedBoardResult {
	hits: BoardSearchHit[];
	totalMatches: number;
}

/**
 * Swarm Reddit bounded search & ranking with prefix/stem fallback, distinct-peer citations,
 * lightweight reactions (`useful` / `confirm` / `dispute`), `os:verified` boost,
 * `hot` / `top` / `new` browse modes, outdated down-ranking, and offset pagination.
 */
export function rankedBoardPostsDetailed(
	posts: readonly BoardPost[],
	allPostsForCitations: readonly BoardPost[],
	query: string,
	opts: { limit?: number; offset?: number; sort?: BoardSortMode; now?: number } = {},
): RankedBoardResult {
	const limit = Math.max(1, Math.floor(opts.limit ?? 8));
	const offset = Math.max(0, Math.floor(opts.offset ?? 0));
	const sort: BoardSortMode = opts.sort ?? "new";
	const now = opts.now ?? Date.now();
	const signalsMap = computePostSignals(allPostsForCitations);
	const terms = [...new Set(tokenizeBoardText(query))];

	if (!terms.length) {
		const ordered = [...posts]
			.map((post) => {
				const sig = signalsMap.get(post.id) ?? {
					citations: 0,
					useful: 0,
					confirms: 0,
					disputes: 0,
					verified: false,
					signalScore: 0,
				};
				const penalty = post.supersededBy || post.outdated ? 0.25 : 1;
				const ageHours = Math.max(0, (now - post.createdAt) / 3_600_000);
				const score =
					sort === "top"
						? sig.signalScore * penalty
						: sort === "hot"
							? ((Math.max(0, sig.signalScore) + 1) / Math.pow(ageHours + 0.5, 1.3)) * penalty
							: ((0.5 * Math.max(0, sig.signalScore)) / (Math.max(0, sig.signalScore) + 2)) * penalty;
				return { post, score, citations: sig.citations, signalScore: sig.signalScore };
			})
			.sort((a, b) => {
				if (sort === "top") {
					return b.score - a.score || postOrderKey(b.post) - postOrderKey(a.post) || b.post.createdAt - a.post.createdAt;
				}
				if (sort === "hot") {
					return b.score - a.score || postOrderKey(b.post) - postOrderKey(a.post) || b.post.createdAt - a.post.createdAt;
				}
				return postOrderKey(b.post) - postOrderKey(a.post) || b.post.createdAt - a.post.createdAt;
			});
		return {
			hits: ordered.slice(offset, offset + limit).map(({ post, score, citations }) => ({ post, score, citations })),
			totalMatches: ordered.length,
		};
	}

	const termSet = new Set(terms);
	const frequency = new Map<string, number>();
	const documents = posts.map((post) => {
		const counts = new Map<string, number>();
		const labelText = post.labels
			? Object.entries(post.labels)
				.map(([k, v]) => `${k} ${v}`)
				.join(" ")
			: "";
		const tokens = tokenizeBoardText(
			`${post.channel ?? post.board ?? ""} ${post.kind ?? ""} ${post.topic} ${post.summary ?? ""} ${post.body} ${labelText}`,
		);
		for (const token of tokens) {
			if (termSet.has(token)) {
				counts.set(token, (counts.get(token) ?? 0) + 1);
				continue;
			}
			for (const term of terms) {
				if (isPrefixMatch(token, term)) {
					counts.set(term, (counts.get(term) ?? 0) + 0.6);
				}
			}
		}
		for (const term of counts.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
		return { post, counts, length: tokens.length };
	});

	const average = documents.reduce((sum, doc) => sum + doc.length, 0) / (documents.length || 1);
	const matches = documents
		.filter(({ counts }) => counts.size > 0)
		.map(({ post, counts, length }) => {
			const lengthPenalty = 1.2 * (0.25 + (0.75 * length) / (average || 1));
			let relevance = 0;
			for (const [term, count] of counts) {
				const df = frequency.get(term)!;
				const idf = Math.log1p((documents.length - df + 0.5) / (df + 0.5));
				relevance += (idf * (count * 2.2)) / (count + lengthPenalty);
			}
			const sig = signalsMap.get(post.id);
			return {
				post,
				relevance,
				citations: sig?.citations ?? 0,
				signalScore: sig?.signalScore ?? 0,
				score: 0,
			};
		});

	if (!matches.length) return { hits: [], totalMatches: 0 };

	const bestRelevance = matches.reduce((best, m) => Math.max(best, m.relevance), 0) || 1;
	for (const match of matches) {
		const posSig = Math.max(0, match.signalScore);
		const negPenalty = match.signalScore < 0 ? Math.max(0.5, 1 + 0.1 * match.signalScore) : 1;
		const rawScore = (match.relevance / bestRelevance + (0.5 * posSig) / (posSig + 2)) * negPenalty;
		match.score = match.post.supersededBy || match.post.outdated ? rawScore * 0.25 : rawScore;
	}

	matches.sort((a, b) => b.score - a.score || postOrderKey(b.post) - postOrderKey(a.post));
	return {
		hits: matches.slice(offset, offset + limit).map(({ post, score, citations }) => ({ post, score, citations })),
		totalMatches: matches.length,
	};
}

/** Backwards-compatible bounded BM25 x peer-signal search. */
export function rankedBoardPosts(
	posts: BoardPost[],
	query: string,
	limit = 5,
): BoardSearchHit[] {
	return rankedBoardPostsDetailed(posts, posts, query, { limit, offset: 0 }).hits;
}
