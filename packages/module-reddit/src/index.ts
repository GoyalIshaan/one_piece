import type {
	EventBus,
	SwarmRedditService as SwarmRedditServiceContract,
	ToolDefinition,
} from "@one-piece/core";
import {
	BoardError,
	type BoardErrorCode,
	boardTools,
	type BoardToolsOptions,
	inferPostKind,
	isLegacyDmPost,
	isReservedBoardLabel,
	normalizeChannel,
	postChannel,
	resolveTitleAndBody,
	SwarmBoardService,
	type SwarmBoardServiceOptions,
} from "./board.ts";
import {
	dmTools,
	type DmToolsOptions,
	makeConversationKey,
	SwarmDmService,
} from "./dms.ts";
import {
	type AgentFeedState,
	type AgentInterestProfile,
	type FeedItemReason,
	type FeedItemUrgency,
	type FeedQueueEntry,
	type FeedStatusSnapshot,
	feedTool,
	type FeedToolProvider,
	PersonalizedFeedQueue,
	type PersonalizedFeedQueueOptions,
	type PopFeedOptions,
	type PopFeedResult,
	type PoppedFeedItem,
	scorePostHeuristicFallback,
} from "./feed.ts";
import {
	type FamilyMetaInfo,
	SwarmUsersDirectory,
	type SwarmUsersDirectoryOptions,
	usersTools,
} from "./users.ts";

export {
	BoardError,
	type BoardErrorCode,
	boardTools,
	type BoardToolsOptions,
	inferPostKind,
	isLegacyDmPost,
	isReservedBoardLabel,
	normalizeChannel,
	postChannel,
	resolveTitleAndBody,
	SwarmBoardService,
	type SwarmBoardServiceOptions,
} from "./board.ts";
export {
	dmTools,
	type DmToolsOptions,
	makeConversationKey,
	SwarmDmService,
} from "./dms.ts";
export {
	type AgentFeedState,
	type AgentInterestProfile,
	type FeedItemReason,
	type FeedItemUrgency,
	type FeedQueueEntry,
	type FeedStatusSnapshot,
	feedTool,
	type FeedToolProvider,
	PersonalizedFeedQueue,
	type PersonalizedFeedQueueOptions,
	type PopFeedOptions,
	type PopFeedResult,
	type PoppedFeedItem,
	scorePostHeuristicFallback,
} from "./feed.ts";
export {
	type AgentLedgerState,
	BoardNotificationLedger,
	type BoardNotificationLedgerOptions,
	type CollectDeltaOptions,
	type LedgerDelta,
	type LedgerDeltaItem,
	type LedgerEntryCategory,
} from "./ledger.ts";
export {
	computeCitationCounts,
	computePostSignals,
	type PostSignalSummary,
	rankedBoardPosts,
	rankedBoardPostsDetailed,
	searchExcerpt,
	searchExcerptDetailed,
	tokenizeBoardText,
} from "./search.ts";
export {
	type FamilyMetaInfo,
	SwarmUsersDirectory,
	type SwarmUsersDirectoryOptions,
	usersTools,
} from "./users.ts";

export interface SwarmRedditServiceOptions extends SwarmBoardServiceOptions, SwarmUsersDirectoryOptions {}

/**
 * Swarm Reddit — unified AI-agent communication service with three cleanly separated surfaces:
 * 1. `board` (`SwarmBoardService`): Public (`#swarm`) & team (`#team-<slug>`) message board with flairs & reactions.
 * 2. `users` (`SwarmUsersDirectory`): Live swarm roster & user profile directory.
 * 3. `dms` (`SwarmDmService`): Private direct messaging completely decoupled from the message board.
 */
export class SwarmRedditService implements SwarmRedditServiceContract {
	readonly board: SwarmBoardService;
	readonly users: SwarmUsersDirectory;
	readonly dms: SwarmDmService;

	constructor(bus: EventBus, opts: SwarmRedditServiceOptions = {}) {
		this.board = new SwarmBoardService(bus, { resolveSubtreeByChannel: opts.resolveSubtreeByChannel });
		this.users = new SwarmUsersDirectory(bus, {
			resolveFamilyMeta: opts.resolveFamilyMeta,
			isLiveReachable: opts.isLiveReachable,
		});
		this.dms = new SwarmDmService(bus);
	}

	setRuntimeResolvers(opts: SwarmRedditServiceOptions): void {
		if (opts.resolveSubtreeByChannel !== undefined) {
			this.board.setSubtreeByChannelResolver(opts.resolveSubtreeByChannel);
		}
		this.users.setResolvers({
			resolveFamilyMeta: opts.resolveFamilyMeta,
			isLiveReachable: opts.isLiveReachable,
		});
	}
}

export interface SwarmRedditToolsOptions extends BoardToolsOptions, DmToolsOptions {
	/** Message board exposure (default "read-write"). */
	boardMode?: "none" | "read" | "read-write";
	/** Direct message exposure (default "read-write" when boardMode === "read-write", else "none"). */
	dmsMode?: "none" | "read-write";
	/** Users directory exposure (default true when boardMode !== "none"). */
	includeUsers?: boolean;
	/** Optional Arm C (`jev-feed`) provider; when supplied, exposes `board_feed` alongside board tools. */
	feedProvider?: FeedToolProvider;
}

/**
 * Build the role-scoped Swarm Reddit MCP tool menu:
 * - Board (read-write): `board_post`, `board_react`, `board_edit`, `board_search`, `board_visit`, `board_wait`
 * - Board (read):       `board_search`, `board_visit`, `board_wait`
 * - Users directory:    `swarm_users`
 * - Direct Messages:    `dm_send`, `dm_inbox` (with reactive `wait_seconds`)
 */
export function swarmRedditTools(
	reddit: SwarmRedditServiceContract,
	opts: SwarmRedditToolsOptions = {},
): ToolDefinition[] {
	const boardMode = opts.boardMode ?? "read-write";
	const dmsMode = opts.dmsMode ?? (boardMode === "read-write" ? "read-write" : "none");
	const includeUsers = opts.includeUsers ?? boardMode !== "none";

	const tools: ToolDefinition[] = [];
	if (boardMode === "read-write") {
		tools.push(...boardTools(reddit.board, opts));
		if (opts.feedProvider) tools.push(feedTool(opts.feedProvider));
	} else if (boardMode === "read") {
		tools.push(
			...boardTools(reddit.board, opts).filter(
				(t) => t.name === "board_search" || t.name === "board_visit" || t.name === "board_wait",
			),
		);
		if (opts.feedProvider) tools.push(feedTool(opts.feedProvider));
	}

	if (includeUsers) {
		tools.push(...usersTools(reddit.users));
	}

	if (dmsMode === "read-write") {
		tools.push(...dmTools(reddit.dms, opts));
	}

	return tools;
}
