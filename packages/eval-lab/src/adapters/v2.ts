import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type DecisionModelClient,
	type DriverConfig,
	type DriverKind,
	type DriverTier,
	type FindingVerifier,
	type QuotaPoolRouter,
	type ReasoningEffort,
} from "@one-piece/core";
import { createDriver, DriverQuotaRouter } from "@one-piece/drivers";
import { createTopology, SwarmOS, TOPOLOGY_NAMES } from "@one-piece/engine";
import { SqliteStore } from "@one-piece/store";
import type {
	CandidateSnapshot,
	EvalTask,
	HarnessAdapter,
	HarnessRunReceipt,
	HarnessRunSpec,
} from "../contracts.ts";
import { sha256Dir } from "../sandbox.ts";

export interface V2AdapterOptions {
	/** Configured v2 QuotaPoolRouter (multi-CLI drivers, PiInProcessDriver, or scripted WorkerDriver). */
	router: QuotaPoolRouter;
	/** Optional EvalTask so its `publicCheck` can be exposed to v2's online `TrustLayer` verifier. */
	task?: EvalTask;
	enableBlindReview?: boolean;
	enableFieldGuide?: boolean;
	reservePct?: number;
	/** Optional System-1 calibrated Decision Model client (e.g., TypeSafe Jev). */
	decisionClient?: DecisionModelClient;
	/** Optional default DM exposure policy for runs using this adapter (overridden by `spec.dmsMode`). */
	dmsMode?: "none" | "read-write";
	/** Optional default board notification mode for runs using this adapter (overridden by `spec.boardPushMode`). */
	boardPushMode?: "off" | "push-ledger" | "jev-feed";
	/** Optional default Push-Ledger / Jev-Feed cadence/budget/relevance overrides (merged with `spec.boardPushConfig`). */
	boardPushConfig?: HarnessRunSpec["boardPushConfig"];
	/** Optional per-role reasoning effort defaults (merged with `spec.effortPolicyByRole`). */
	effortPolicyByRole?: Partial<Record<string, ReasoningEffort>>;
	/** Optional overrides passed to `createTopology(name, options)`. */
	topologyOptions?: Record<string, unknown>;
}

const TOPOLOGY_ALIASES: Record<string, string> = {
	solo: "single",
	swarm: "pull-refinery",
	"scalemas-peers": "substrate-peers",
};

function resolveV2TopologyName(spec: HarnessRunSpec): string {
	if (spec.controlRung === "solo") return "single";
	const raw = spec.topology ?? "pull-refinery";
	const mapped = TOPOLOGY_ALIASES[raw] ?? raw;
	if ((TOPOLOGY_NAMES as readonly string[]).includes(mapped)) return mapped;
	return "pull-refinery";
}

function bridgePublicVerifier(task: EvalTask | undefined, spec: HarnessRunSpec): FindingVerifier | undefined {
	if (!task?.publicCheck) return undefined;
	const checkFn = task.publicCheck.bind(task);
	return {
		name: `${task.id}-public-check`,
		version: "1.0.0",
		scopes: ["deliverable"],
		defaultScope: "deliverable",
		async check({ workspace, signal }) {
			const res = await checkFn({
				artifactDir: workspace,
				seed: spec.seed,
				n: spec.totalSeats ?? spec.privateShards?.length ?? spec.swarmSize,
				options: spec.taskOptions ?? {},
				signal,
			});
			return {
				status: res.passed ? "passed" : "failed",
				message: res.details,
				score: res.score,
			};
		},
	};
}

/**
 * Live Layer-E adapter for `one_piece` v2 (`SwarmOS` + 5 native `TopologyPlugin`s +
 * `DriverQuotaRouter` + `TrustLayer` + `CloseoutController`).
 *
 * Captures every intermediate frozen finding snapshot with `(atTokens, atWallMs)` so
 * `extractScorecard` reconstructs exact Anytime Frontiers Q*(b, t) and `nominationLoss`.
 */
export function createV2Adapter(options: V2AdapterOptions): HarnessAdapter {
	const driverIds = options.router.drivers().map((d) => d.id);
	return {
		name: `v2-swarm(${driverIds.join("+") || "custom"})`,
		async run(spec: HarnessRunSpec, signal?: AbortSignal): Promise<HarnessRunReceipt> {
			const store = new SqliteStore(spec.dbPath);
			const began = Date.now();
			const topologyName = resolveV2TopologyName(spec);
			const denyPaths = [...spec.hiddenDenyPaths];

			let cumulativeTokens = 0;
			const snapshotMeta = new Map<string, { atTokens: number; atWallMs: number }>();
			const pendingChargeKeys: string[] = [];

			let os: SwarmOS | undefined;
			try {
				os = await SwarmOS.create({
					runId: spec.runId,
					runDir: spec.runDir,
					workspace: spec.workspaceDir,
					topology: topologyName,
					deniedReadPaths: denyPaths,
					goal: {
						title: `${spec.taskId} (seed ${spec.seed})`,
						text: spec.injectedPrompt ? `${spec.goal}\n\n${spec.injectedPrompt}` : spec.goal,
						rubric: spec.rubric,
					},
					budget: {
						...(spec.budget.tokens !== undefined ? { tokens: spec.budget.tokens } : {}),
						...(spec.budget.usd !== undefined ? { usd: spec.budget.usd } : {}),
						...(spec.budget.cpuSeconds !== undefined ? { cpu_seconds: spec.budget.cpuSeconds } : {}),
					},
					wallSeconds:
						spec.budget.wallClockMs !== undefined
							? Math.max(1, Math.ceil(spec.budget.wallClockMs / 1000))
							: undefined,
					activeSeconds:
						spec.budget.activeRuntimeMs !== undefined
							? Math.max(1, Math.ceil(spec.budget.activeRuntimeMs / 1000))
							: undefined,
					reservePct: options.reservePct ?? 0.12,
					verifier: bridgePublicVerifier(options.task, spec),
					enableBlindReview: options.enableBlindReview ?? false,
					enableFieldGuide: options.enableFieldGuide ?? true,
					decisionClient: options.decisionClient,
					controlMode: "eval",
					dmsMode: spec.dmsMode ?? options.dmsMode,
					boardPushMode: spec.boardPushMode ?? options.boardPushMode,
					boardPushPolicy:
						options.boardPushConfig || spec.boardPushConfig
							? { ...(options.boardPushConfig ?? {}), ...(spec.boardPushConfig ?? {}) }
							: undefined,
					effortPolicyByRole: (() => {
						const merged: Record<string, ReasoningEffort> = {};
						for (const [role, eff] of Object.entries(options.effortPolicyByRole ?? {})) {
							if (eff) merged[role] = eff;
						}
						for (const [role, eff] of Object.entries(spec.effortPolicyByRole ?? {})) {
							if (eff) merged[role] = eff as ReasoningEffort;
						}
						return Object.keys(merged).length ? (merged as Partial<Record<import("@one-piece/core").Role, ReasoningEffort>>) : undefined;
					})(),
					networkOffWorkers: true,
					allowDockerSocket: spec.allowDockerSocket ?? false,
					rawConfig: {
						evalLab: {
							taskId: spec.taskId,
							seed: spec.seed,
							controlRung: spec.controlRung,
							swarmSize: spec.swarmSize,
							budgetMode: spec.budgetMode,
						},
					},
					store,
					router: options.router instanceof DriverQuotaRouter ? options.router.forRun() : options.router,
				});

				const unsub = os.bus.on((ev) => {
					if (ev.type === "budget.charged") {
						cumulativeTokens += Number(ev.data.tokens ?? 0);
						// Backfill snapshots submitted via MCP *during* a turn before that turn's budget.charged arrived.
						while (pendingChargeKeys.length > 0) {
							const k = pendingChargeKeys.pop()!;
							const existing = snapshotMeta.get(k);
							if (existing && existing.atTokens < cumulativeTokens) {
								existing.atTokens = cumulativeTokens;
							}
						}
					} else if (ev.type === "finding.reported") {
						const key = `${String(ev.data.findingId ?? "")}:${String(ev.data.revision ?? 1)}`;
						snapshotMeta.set(key, { atTokens: cumulativeTokens, atWallMs: Date.now() - began });
						if (cumulativeTokens === 0 || ev.nodeId) pendingChargeKeys.push(key);
					}
				});

				const n = Math.max(1, spec.swarmSize);
				const firstClassSeats = spec.seats;
				const shards = firstClassSeats?.length ? firstClassSeats.map((s) => s.privateDir) : (spec.privateShards ?? []);
				const totalSeats = spec.totalSeats ?? firstClassSeats?.length ?? shards.length ?? n;

				const buildSeatPrompt = (seatIdx: number, shardDir: string, multiPeer: boolean): string => {
					const seat = firstClassSeats?.[seatIdx];
					if (seat) return multiPeer ? seat.prompt : seat.soloPrompt;
					if (multiPeer && spec.seatPrompts?.[seatIdx]) return spec.seatPrompts[seatIdx]!;
					if (!multiPeer) {
						const soloPrompt =
							spec.soloSeatPrompts?.[seatIdx] ??
							(spec.soloSeatPrompts?.length === 1 && shards.length === 1 ? spec.soloSeatPrompts[0] : undefined);
						if (soloPrompt) return soloPrompt;
					}
					const shardFile = join(shardDir, "shard.json");
					if (!multiPeer) {
						return [
							`Seat assignment: You are Seat ${seatIdx} of ${totalSeats} (seats 0..${totalSeats - 1}).`,
							`Your private shard directory is: ${shardDir} (primary file: ${shardFile})`,
							"Other seats' private shards and hidden grading directories are kernel-denied by the sandbox.",
							`Write your deliverable in your workspace using only information you can legally access.`,
						].join("\n");
					}
					return [
						`Seat assignment: You are Seat ${seatIdx} of ${totalSeats} (seats 0..${totalSeats - 1}).`,
						`Your private shard directory is: ${shardDir} (primary file: ${shardFile})`,
						"Other seats' private shards are kernel-denied by the sandbox — coordinate with peers via Swarm Reddit (`board_post`, `board_react`, `board_edit`, `board_wait`, `board_search`, `board_visit`, `swarm_users`, `dm_send`, `dm_inbox`)!",
						`Read ONLY your own shard, publish concise findings promptly, wait for all ${totalSeats} seats with \`board_wait\`, and write your seat deliverable cleanly in your worktree.`,
					].join("\n");
				};

				const supportsSeatConfigs = topologyName === "substrate-peers" || topologyName === "elastic-phase" || topologyName === "adaptive";
				const seatConfigs =
					supportsSeatConfigs && shards.length > 0
						? Array.from({ length: Math.max(2, n) }, (_, idx) => {
							const myShard = shards[idx];
							const siblingDenies = shards.filter((_, j) => j !== idx);
							return {
								handle: firstClassSeats?.[idx]?.handle ?? `seat-${idx}`,
								deniedReadPaths: [...denyPaths, ...siblingDenies],
								seatPrompt: myShard ? buildSeatPrompt(idx, myShard, true) : undefined,
							};
						})
						: undefined;

				const singleSeatIdx = spec.seatIndex ?? 0;
				const singleShard = shards.length === 1 ? shards[0] : shards[singleSeatIdx];
				const singleDeniedReads = [...denyPaths, ...shards.filter((p) => p !== singleShard)];
				const singleExtra =
					topologyName === "single"
						? {
							handle: firstClassSeats?.[singleSeatIdx]?.handle ?? (shards.length > 0 ? `seat-${singleSeatIdx}` : "solo"),
							deniedReadPaths: singleDeniedReads,
							seatPrompt: singleShard ? buildSeatPrompt(singleSeatIdx, singleShard, false) : undefined,
						}
						: {};

				const plugin = createTopology(topologyName, {
					maxWorkers: n,
					concurrency: n,
					peers: Math.max(2, n),
					populationPerGen: n,
					controlMode: "eval",
					rounds: shards.length > 0 ? 1 : 2,
					...(seatConfigs ? { seatConfigs } : {}),
					...singleExtra,
					...options.topologyOptions,
				});

				const outcome = await os.execute(plugin, signal);
				unsub();

				// Build complete CandidateSnapshot[] from persisted findings + frozen snapshots
				const findings = store.list("findings", { runId: spec.runId });
				const snapshots: CandidateSnapshot[] = [];
				for (const f of findings) {
					for (const sub of f.submissions) {
						const dir = sub.snapshotDir ?? join(spec.runDir, "submissions", f.id, String(sub.revision));
						if (!existsSync(dir)) continue;
						const key = `${f.id}:${sub.revision}`;
						const meta = snapshotMeta.get(key);
						const verdictForRev = f.rounds.findLast((r) => r.revision === sub.revision)?.verdict;
						const accepted = verdictForRev === "accepted" || (verdictForRev === undefined && f.status === "accepted");
						snapshots.push({
							id: `${f.id}-r${sub.revision}`,
							agentId: f.authorAgentId,
							dir,
							sha256: sub.artifactSha256 ?? sha256Dir(dir),
							atTokens: meta?.atTokens ?? cumulativeTokens,
							atWallMs: meta?.atWallMs ?? Math.max(0, sub.at - began),
							acceptedByVerifier: accepted,
							revision: sub.revision,
							findingId: f.id,
						});
					}
				}

				const nomEvents = store.events(spec.runId, { types: ["run.nominated"] });
				const lastNom = nomEvents.at(-1);
				const wasAutoNominated = Boolean(lastNom?.data.auto);
				const wasPartialFallback = Boolean(lastNom?.data.partialFallback);
				const nominatedFindingId = outcome.nominatedFindingId;
				const nominatedRevision = outcome.nominatedRevision ?? 1;

				// Respect spec.autoNominate: when autoNominate is disabled, ignore mechanical closeout nomination
				const allowNomination = Boolean(nominatedFindingId) && (spec.autoNominate || !wasAutoNominated);
				const nomDir = allowNomination
					? join(spec.runDir, "submissions", nominatedFindingId!, String(nominatedRevision))
					: undefined;
				const validNomDir = nomDir && existsSync(nomDir) ? nomDir : undefined;
				const nomSnap = validNomDir
					? snapshots.find((s) => s.findingId === nominatedFindingId && s.revision === nominatedRevision)
					: undefined;

				const agents = store.list("agents", { runId: spec.runId });
				const usedDrivers = [...new Set(agents.map((a) => a.driverId).filter(Boolean))];
				const usedModels = [...new Set(agents.map((a) => a.model).filter((m): m is string => Boolean(m)))];

				const receiptNomination = validNomDir
					? {
						nominatedArtifactDir: validNomDir,
						nominatedSha256: nomSnap?.sha256 ?? sha256Dir(validNomDir),
						nominatedAtTokens: nomSnap?.atTokens ?? cumulativeTokens,
						nominatedAtWallMs: nomSnap?.atWallMs ?? Date.now() - began,
						autoNominated: wasAutoNominated,
						...(wasPartialFallback ? { partialFallback: true as const } : {}),
					}
					: { autoNominated: false as const };

				return {
					runId: spec.runId,
					status: outcome.status,
					...receiptNomination,
					candidateSnapshots: snapshots,
					harnessFaults: [],
					driverIds: usedDrivers.length ? usedDrivers : driverIds,
					modelIds: usedModels,
				};
			} finally {
				if (os) await os.dispose();
				store.close();
			}
		},
	};
}

export interface RunConfigModelEntry {
	id: string;
	provider?: string;
	driver: DriverKind;
	model?: string;
	model_prefix?: string;
	orchestrator_model?: string;
	tier?: DriverTier;
	max_concurrent?: number;
	subscription_mode?: boolean;
	context_window?: number;
	supported_efforts?: ReasoningEffort[];
	default_effort?: ReasoningEffort;
	orchestrator_effort?: ReasoningEffort;
	quota_burn?: string;
	approx_cost_tier?: string;
	speed?: string;
	strengths?: string[];
	weaknesses?: string[];
	weight?: number;
	extra_args?: string[];
}

export interface EvalRunRouterConfig {
	routing?: {
		concurrency_mode?: "physics" | "fixed";
		roles?: Record<string, string[]>;
	};
	effort_policy?: {
		default_by_role?: Record<string, ReasoningEffort>;
		escalate_on_stall_or_retry?: Record<string, ReasoningEffort>;
		clamp_to_model_supported?: boolean;
		allow_director_per_spawn_override?: boolean;
		allow_planner_per_spawn_override?: boolean;
	};
	models: RunConfigModelEntry[];
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);

export function parseEffortOverrideMap(raw?: string): Partial<Record<string, ReasoningEffort>> {
	if (!raw?.trim()) return {};
	const out: Partial<Record<string, ReasoningEffort>> = {};
	for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
		const eq = part.indexOf("=");
		if (eq <= 0) continue;
		const role = part.slice(0, eq).trim().toLowerCase();
		const eff = part.slice(eq + 1).trim().toLowerCase() as ReasoningEffort;
		if (role && VALID_EFFORTS.has(eff)) out[role] = eff;
	}
	return out;
}

export function extractEffortPolicyFromRunConfig(
	configPathOrObj: string | EvalRunRouterConfig | undefined,
	opts: { globalEffort?: ReasoningEffort; byRoleOverride?: Partial<Record<string, ReasoningEffort>> } = {},
): Partial<Record<string, ReasoningEffort>> | undefined {
	const parsed: EvalRunRouterConfig | undefined =
		typeof configPathOrObj === "string"
			? (JSON.parse(readFileSync(configPathOrObj, "utf8")) as EvalRunRouterConfig)
			: configPathOrObj;
	const merged: Partial<Record<string, ReasoningEffort>> = {};
	for (const [role, eff] of Object.entries(parsed?.effort_policy?.default_by_role ?? {})) {
		if (VALID_EFFORTS.has(eff)) merged[role.toLowerCase()] = eff;
	}
	if (opts.globalEffort && VALID_EFFORTS.has(opts.globalEffort)) {
		for (const role of ["root", "planner", "worker", "explorer", "integrator", "reviewer"]) {
			merged[role] = opts.globalEffort;
		}
	}
	for (const [role, eff] of Object.entries(opts.byRoleOverride ?? {})) {
		if (eff && VALID_EFFORTS.has(eff)) merged[role.toLowerCase()] = eff;
	}
	return Object.keys(merged).length ? merged : undefined;
}

/**
 * Construct a multi-CLI `DriverQuotaRouter` from a structured JSON run config
 * (supporting multiple models per CLI, tiers, per-role pools, effort levels, and capability profiles).
 */
export function createRouterFromRunConfig(
	configPathOrObj: string | EvalRunRouterConfig,
	opts: { concurrencyMode?: "physics" | "fixed"; globalEffort?: ReasoningEffort } = {},
): DriverQuotaRouter {
	const parsed: EvalRunRouterConfig = typeof configPathOrObj === "string"
		? (JSON.parse(readFileSync(configPathOrObj, "utf8")) as EvalRunRouterConfig)
		: configPathOrObj;
	if (!Array.isArray(parsed.models) || parsed.models.length === 0) {
		throw new Error("Router config must define a non-empty `models` array");
	}
	const effortOverride = opts.globalEffort && VALID_EFFORTS.has(opts.globalEffort) ? opts.globalEffort : undefined;
	const configs: DriverConfig[] = parsed.models.map((m) => ({
		id: m.id,
		kind: m.driver,
		tier: m.tier ?? "standard",
		...(m.model ? { model: m.model } : {}),
		...(m.model_prefix ? { modelPrefix: m.model_prefix } : {}),
		...(m.orchestrator_model ? { orchestratorModel: m.orchestrator_model } : {}),
		...((effortOverride ?? m.default_effort) ? { effort: effortOverride ?? m.default_effort } : {}),
		...((effortOverride ?? m.orchestrator_effort) ? { orchestratorEffort: effortOverride ?? m.orchestrator_effort } : {}),
		...(m.supported_efforts?.length ? { supportedEfforts: m.supported_efforts } : {}),
		maxConcurrent: m.max_concurrent ?? 2,
		subscriptionMode: m.subscription_mode ?? true,
		...(m.weight !== undefined ? { weight: m.weight } : {}),
		...(m.extra_args?.length ? { extraArgs: m.extra_args } : {}),
		profile: {
			provider: m.provider,
			contextWindow: m.context_window,
			quotaBurn: m.quota_burn,
			approxCostTier: m.approx_cost_tier,
			speed: m.speed,
			strengths: m.strengths,
			weaknesses: m.weaknesses,
		},
	}));
	const entries = configs.map((config) => ({ driver: createDriver(config), config }));
	const allIds = configs.map((c) => c.id);
	const configuredRoles = parsed.routing?.roles ?? {};
	const roles: Record<string, string[]> = {
		default: configuredRoles.default ?? allIds,
		worker: configuredRoles.worker ?? allIds,
		planner: configuredRoles.planner ?? allIds,
		explorer: configuredRoles.explorer ?? allIds,
		integrator: configuredRoles.integrator ?? allIds,
		reviewer: configuredRoles.reviewer ?? allIds,
		refinery: configuredRoles.refinery ?? configuredRoles.integrator ?? allIds,
		...configuredRoles,
	};
	return new DriverQuotaRouter({
		drivers: entries,
		roles,
		concurrencyMode: opts.concurrencyMode ?? parsed.routing?.concurrency_mode ?? "physics",
	});
}

/**
 * Convenience helper to construct a v2 `DriverQuotaRouter` from CLI driver specs
 * (`codex`, `codex-exec`, `claude-cli`, `gemini`/`agy`, `grok`, with optional `:model[@effort]` suffix like `codex:gpt-6.2-astra@high`)
 * for live CLI benchmark runs.
 */
export function createCliV2Router(
	driverSpecs: readonly string[],
	opts: { concurrencyMode?: "physics" | "fixed" } = {},
): DriverQuotaRouter {
	const configs: DriverConfig[] = driverSpecs.map((raw) => {
		const trimmed = raw.trim();
		const atIdx = trimmed.lastIndexOf("@");
		const withoutEffort = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
		const effortRaw = atIdx > 0 ? (trimmed.slice(atIdx + 1).trim().toLowerCase() as ReasoningEffort) : undefined;
		const colonIdx = withoutEffort.indexOf(":");
		const id = (colonIdx > 0 ? withoutEffort.slice(0, colonIdx) : withoutEffort).toLowerCase();
		const model = colonIdx > 0 ? withoutEffort.slice(colonIdx + 1).trim() || undefined : undefined;
		const modelOpt = {
			...(model ? { model } : {}),
			...(effortRaw ? { effort: effortRaw } : {}),
		};
		switch (id) {
			case "codex":
			case "codex-app-server":
				return { id: "codex", kind: "codex-app-server", maxConcurrent: 2, subscriptionMode: true, ...modelOpt };
			case "codex-exec":
				return { id: "codex-exec", kind: "codex-exec", maxConcurrent: 2, subscriptionMode: true, ...modelOpt };
			case "claude-cli":
				return {
					id: "claude-cli",
					kind: "claude-cli",
					...(model ? {} : { model: "sonnet" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "gemini":
				return {
					id: "gemini",
					kind: "agy-acp",
					...(model ? {} : { model: "gemini-4-neon-medium", modelPrefix: "gemini-4-neon", orchestratorModel: "gemini-4-neon-low" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "agy":
			case "agy-acp":
				return {
					id: "agy",
					kind: "agy-acp",
					...(model ? {} : { model: "gemini-4-neon-medium", modelPrefix: "gemini-4-neon", orchestratorModel: "gemini-4-neon-low" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "claude":
				return {
					id: "claude",
					kind: "agy-acp",
					...(model ? {} : { model: "claude-sonnet-5-5-medium", modelPrefix: "claude-sonnet-5-5", orchestratorModel: "claude-sonnet-5-5-low" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "gemini-acp":
				return {
					id: "gemini-acp",
					kind: "gemini-acp",
					...(model ? {} : { orchestratorModel: "gemini-3.5-flash" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "gemini-cli":
			case "gemini-legacy":
				return {
					id: "gemini-cli",
					kind: "gemini-cli",
					...(model ? {} : { orchestratorModel: "gemini-3.5-flash" }),
					maxConcurrent: 2,
					subscriptionMode: true,
					...modelOpt,
				};
			case "grok":
			case "grok-acp":
				return { id: "grok", kind: "grok-acp", maxConcurrent: 2, subscriptionMode: true, ...modelOpt };
			case "grok-cli":
				return { id: "grok-cli", kind: "grok-cli", maxConcurrent: 2, subscriptionMode: true, ...modelOpt };
			default:
				throw new Error(`Unknown CLI driver "${raw}". Supported: codex, codex-exec, claude-cli, claude, gemini, gemini-acp, gemini-cli, agy, grok, grok-acp, grok-cli`);
		}
	});
	const entries = configs.map((config) => ({ driver: createDriver(config), config }));
	const ids = configs.map((c) => c.id);
	return new DriverQuotaRouter({
		drivers: entries,
		roles: { default: ids, worker: ids, planner: ids, reviewer: ids, refinery: ids },
		concurrencyMode: opts.concurrencyMode ?? "fixed",
	});
}
