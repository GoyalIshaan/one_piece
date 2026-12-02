import {
	assertNever,
	type DriverConfig,
	type DriverHealth,
	type DriverPoolSelection,
	type DriverTier,
	type EventBus,
	type ProviderQuotaRecord,
	type QuotaDriverStatus,
	type QuotaErrorClass,
	type QuotaPoolRouter,
	type Role,
	type SlotPermitState,
	transitionQuotaRecord,
	transitionSlotPermit,
	type WorkerDriver,
} from "@one-piece/core";
import { PhysicsConcurrencyGovernor, type PhysicsGovernorOptions } from "./physics-governor.ts";

const TIER_RANK: Record<DriverTier, number> = {
	sidekick: 0,
	standard: 1,
	frontier: 2,
};

export interface QuotaRouterOptions {
	drivers: Array<{ driver: WorkerDriver; config: DriverConfig }>;
	roles: Record<string, string[]>;
	bus?: EventBus;
	runId?: string;
	/** Concurrency scaling mode: "fixed" preserves static maxConcurrent; "physics" enables AIMD + RAM/CPU/disk backpressure. */
	concurrencyMode?: "physics" | "fixed";
	/** Optional physics governor tuning (e.g., worktreeRoot, probe override for testing). */
	physics?: PhysicsGovernorOptions;
	now?: () => number;
}

interface AcquireOpts {
	preferredDriverId?: string;
	avoidDrivers?: readonly string[];
	minTier?: DriverTier;
	maxTier?: DriverTier;
	requireOutputSchema?: boolean;
	strictCapabilities?: boolean;
	preferInProcess?: boolean;
	preferFastOrchestrator?: boolean;
	signal?: AbortSignal;
}

interface PoolWaiter {
	readonly role: Role;
	readonly opts: AcquireOpts;
	readonly enqueuedAt: number;
	readonly resolve: (selection: DriverPoolSelection) => void;
	readonly reject: (err: Error) => void;
	readonly cleanup: () => void;
}

interface QuotaRuntime {
	readonly bus: EventBus;
	readonly runId: string;
}

/**
 * Unified Pool Condition-Queue Router for multi-CLI + API drivers.
 * - Eliminates two-phase select-then-wait hold-and-wait deadlocks by construction:
 *   callers wait on a single pool queue and immediately acquire whichever eligible
 *   driver frees a slot first.
 * - Tracks healthy / cooldown / drained state in SQLite (zero retries on Class 3 hard auth/cap).
 * - Enforces cross-provider exclusion (`avoidDrivers`), capability routing (`requireOutputSchema`,
 *   `strictCapabilities`, `preferInProcess`), and least-loaded provider diversity.
 */
export class DriverQuotaRouter implements QuotaPoolRouter {
	private readonly driverMap = new Map<
		string,
		{ driver: WorkerDriver; config: DriverConfig; maxConcurrent: number; running: number }
	>();
	private readonly emaLatencyMs = new Map<string, number>();
	private readonly states = new Map<string, ProviderQuotaRecord>();
	private readonly waiters: PoolWaiter[] = [];
	private cooldownWakeupTimer?: ReturnType<typeof setTimeout>;
	private readonly roles: Record<string, string[]>;
	private readonly governor: PhysicsConcurrencyGovernor;
	private bus?: EventBus;
	private runId?: string;
	private readonly now: () => number;
	private rotation = 0;

	constructor(opts: QuotaRouterOptions) {
		this.roles = opts.roles;
		this.bus = opts.bus;
		this.runId = opts.runId;
		this.now = opts.now ?? Date.now;
		const resolvedMode = opts.concurrencyMode ?? opts.physics?.mode ?? (opts.drivers.some((d) => d.config.concurrencyMode === "physics") ? "physics" : "fixed");
		this.governor = new PhysicsConcurrencyGovernor({
			...opts.physics,
			mode: resolvedMode,
			now: this.now,
		});
		for (const entry of opts.drivers) {
			const maxConcurrent = Math.max(1, entry.config.maxConcurrent ?? (entry.config.kind === "pi-in-process" ? 4 : 2));
			this.governor.registerDriver(entry.driver.id, entry.config);
			this.driverMap.set(entry.driver.id, {
				driver: entry.driver,
				config: entry.config,
				maxConcurrent,
				running: 0,
			});
			this.states.set(entry.driver.id, {
				id: `quota-${entry.driver.id}`,
				runId: opts.runId,
				driverId: entry.driver.id,
				state: "healthy",
				consecutiveErrors: 0,
				updatedAt: this.now(),
			});
		}
	}

	attachBus(bus: EventBus, runId: string): void {
		this.bus = bus;
		this.runId = runId;
		for (const rec of this.states.values()) {
			rec.runId = runId;
			this.persistState(rec);
		}
	}

	/** Share provider permits and cooldowns while each concurrent run owns its trace. */
	forRun(): QuotaPoolRouter {
		let runtime: QuotaRuntime | undefined;
		return {
			attachBus: (bus, runId) => {
				runtime = { bus, runId };
				for (const state of this.states.values()) this.persistState(state, runtime);
			},
			drivers: () => this.drivers(),
			getDriver: (id) => this.getDriver(id),
			getDriverTier: (id) => this.getDriverTier(id),
			getDriverConfig: (id) => this.getDriverConfig(id),
			healthCheckAll: () => this.healthCheckAll(),
			acquireForRole: (role, opts) => this.acquireForRole(role, opts),
			reportQuotaError: (id, error) => this.reportQuotaError(id, error, runtime),
			reportSuccess: (id) => this.reportSuccess(id, runtime),
			reportTurnLatency: (id, durationMs) => this.reportTurnLatency(id, durationMs),
			status: () => this.status(),
		};
	}

	drivers(): WorkerDriver[] {
		return [...this.driverMap.values()].map((d) => d.driver);
	}

	getDriver(id: string): WorkerDriver | undefined {
		return this.driverMap.get(id)?.driver;
	}

	getDriverTier(id: string): DriverTier {
		return this.driverMap.get(id)?.config.tier ?? "standard";
	}

	getDriverConfig(id: string): DriverConfig | undefined {
		return this.driverMap.get(id)?.config;
	}

	async healthCheckAll(): Promise<DriverHealth[]> {
		return Promise.all(this.drivers().map((d) => d.healthCheck()));
	}

	private isHealthy(driverId: string): boolean {
		const record = this.states.get(driverId);
		if (!record) return false;
		const { next, changed } = transitionQuotaRecord(record, { type: "tick", now: this.now() });
		if (changed) {
			this.states.set(driverId, next);
			this.persistState(next);
		}
		return next.state === "healthy";
	}

	/** Compute the ordered candidate pool of healthy drivers satisfying the caller's role & capability constraints. */
	private computeEligibleIds(role: Role, opts: AcquireOpts): string[] {
		const configuredIds = this.roles[role] ?? this.roles.default ?? [...this.driverMap.keys()];
		const healthy = configuredIds.filter((id) => this.driverMap.has(id) && this.isHealthy(id));
		if (!healthy.length) {
			throw new Error(`No healthy drivers available for role "${role}" (configured: ${configuredIds.join(", ")})`);
		}

		let eligible = healthy;
		if (opts.requireOutputSchema) {
			const schemaCapable = eligible.filter((id) => this.driverMap.get(id)?.driver.capabilities.supportsOutputSchema);
			if (schemaCapable.length) {
				eligible = schemaCapable;
			} else if (opts.strictCapabilities) {
				throw new Error(`No healthy driver supports required outputSchema for role "${role}" (healthy: ${healthy.join(", ")})`);
			}
		}

		if (opts.minTier !== undefined || opts.maxTier !== undefined) {
			const minRank = opts.minTier ? TIER_RANK[opts.minTier] : 0;
			const maxRank = opts.maxTier ? TIER_RANK[opts.maxTier] : 2;
			const inBand = eligible.filter((id) => {
				const r = TIER_RANK[this.getDriverTier(id)];
				return r >= minRank && r <= maxRank;
			});
			if (inBand.length) {
				eligible = inBand;
			} else if (opts.minTier !== undefined) {
				const bestRank = Math.max(...eligible.map((id) => TIER_RANK[this.getDriverTier(id)]));
				eligible = eligible.filter((id) => TIER_RANK[this.getDriverTier(id)] === bestRank);
			} else if (opts.maxTier !== undefined) {
				const lowestRank = Math.min(...eligible.map((id) => TIER_RANK[this.getDriverTier(id)]));
				eligible = eligible.filter((id) => TIER_RANK[this.getDriverTier(id)] === lowestRank);
			}
		}

		if (opts.preferredDriverId && eligible.includes(opts.preferredDriverId)) {
			return [opts.preferredDriverId];
		}

		const avoided = new Set(opts.avoidDrivers ?? []);
		const preferred = eligible.filter((id) => !avoided.has(id));
		let basePool = preferred.length ? preferred : eligible;

		// Control-plane preference: route planner/reviewer to fast in-process API driver when available in the pool.
		if (opts.preferInProcess && !opts.preferredDriverId) {
			const inProc = basePool.filter((id) => this.driverMap.get(id)?.driver.kind === "pi-in-process");
			if (inProc.length) basePool = inProc;
		}

		// Note: `preferFastOrchestrator` intentionally does NOT hard-exclude drivers by `supportsSteer`/
		// `supportsOutputSchema` here; strict schema routing is handled by `requireOutputSchema`, while
		// critical-path speed selection is driven dynamically by live observed EMA turn latency in `pickFreeDriver`.
		return basePool;
	}

	/** Pick the least-loaded eligible driver that currently has free capacity, or undefined if all eligible drivers are busy. */
	private pickFreeDriver(eligibleIds: readonly string[], preferLowLatency = false): string | undefined {
		const withFreeSlots = eligibleIds.filter((id) => {
			const d = this.driverMap.get(id);
			if (!d) return false;
			const limit = this.governor.effectiveLimit(id, d.running);
			return d.running < limit;
		});
		if (!withFreeSlots.length) return undefined;

		let candidatePool = withFreeSlots;
		if (preferLowLatency && withFreeSlots.length > 1) {
			const withLatency = withFreeSlots
				.map((id) => ({ id, ms: this.emaLatencyMs.get(id) }))
				.filter((x): x is { id: string; ms: number } => x.ms !== undefined && Number.isFinite(x.ms));
			const unsampled = withFreeSlots.filter((id) => !this.emaLatencyMs.has(id));
			if (withLatency.length >= 2) {
				const minMs = Math.min(...withLatency.map((x) => x.ms));
				const fastSampled = withLatency.filter((x) => x.ms <= minMs * 1.5).map((x) => x.id);
				// Keep unsampled healthy drivers eligible so live latency telemetry can measure every driver
				// instead of permanently starving drivers that have not yet run a turn.
				const fast = [...fastSampled, ...unsampled];
				if (fast.length) candidatePool = fast;
			} else if (withLatency.length === 1 && unsampled.length > 0 && withLatency[0]!.ms > 20_000) {
				// If the sole sampled driver was slow on an orchestrator turn (>20s), probe unsampled
				// fast-configured candidates before picking the slow driver again.
				const fastUnsampled = unsampled.filter((id) => {
					const entry = this.driverMap.get(id);
					return Boolean(entry?.config.orchestratorModel || entry?.driver.capabilities.supportsSteer);
				});
				candidatePool = fastUnsampled.length ? fastUnsampled : unsampled;
			} else {
				// Cold-start tie-break before EMA telemetry converges: prefer drivers configured with an
				// explicit fast `orchestratorModel` or interactive steering over unconfigured deep-reasoners.
				const fastConfigured = withFreeSlots.filter((id) => {
					const entry = this.driverMap.get(id);
					return Boolean(entry?.config.orchestratorModel || entry?.driver.capabilities.supportsSteer);
				});
				if (fastConfigured.length) candidatePool = fastConfigured;
			}
		}

		const utilOf = (id: string): number => {
			const d = this.driverMap.get(id)!;
			const w = Math.max(0.01, d.config.weight ?? 1);
			const limit = Math.max(1, this.governor.effectiveLimit(id, d.running));
			return d.running / limit / w;
		};
		const minUtil = Math.min(...candidatePool.map(utilOf));
		const tiedPool = candidatePool.filter((id) => utilOf(id) <= minUtil + 1e-9);
		const weights = tiedPool.map((id) => Math.max(0.01, this.driverMap.get(id)!.config.weight ?? 1));
		const total = weights.reduce((a, b) => a + b, 0);
		this.rotation = (this.rotation + 0.618_033_988_75) % 1;
		let point = this.rotation * total;
		let chosenId = tiedPool[0]!;
		for (let i = 0; i < tiedPool.length; i++) {
			point -= weights[i]!;
			if (point <= 0) {
				chosenId = tiedPool[i]!;
				break;
			}
		}
		return chosenId;
	}

	private grantSlot(driverId: string, waitedMs: number): DriverPoolSelection {
		const entry = this.driverMap.get(driverId)!;
		entry.running += 1;
		let permitState: SlotPermitState = "held";
		const apply = (event: "park" | "unpark" | "release") => {
			const res = transitionSlotPermit(permitState, event);
			permitState = res.next;
			if (res.runningDelta !== 0) {
				entry.running = Math.max(0, entry.running + res.runningDelta);
			}
			if (res.shouldDispatch) {
				this.dispatchWaiters();
			}
		};
		return {
			driver: entry.driver,
			park: () => apply("park"),
			unpark: () => apply("unpark"),
			release: () => apply("release"),
			waitedMs,
		};
	}

	private earliestCooldownUntil(role: Role, opts: AcquireOpts): number | undefined {
		const configuredIds = this.roles[role] ?? this.roles.default ?? [...this.driverMap.keys()];
		let earliest: number | undefined;
		for (const id of configuredIds) {
			const entry = this.driverMap.get(id);
			if (!entry) continue;
			if (opts.requireOutputSchema && opts.strictCapabilities && !entry.driver.capabilities.supportsOutputSchema) {
				continue;
			}
			const rec = this.states.get(id);
			if (rec?.state === "cooldown") {
				if (earliest === undefined || rec.cooldownUntil < earliest) {
					earliest = rec.cooldownUntil;
				}
			}
		}
		return earliest;
	}

	private scheduleCooldownWakeup(): void {
		if (this.cooldownWakeupTimer) {
			clearTimeout(this.cooldownWakeupTimer);
			this.cooldownWakeupTimer = undefined;
		}
		if (!this.waiters.length) return;
		let earliest: number | undefined;
		for (const waiter of this.waiters) {
			const t = this.earliestCooldownUntil(waiter.role, waiter.opts);
			if (t !== undefined && (earliest === undefined || t < earliest)) {
				earliest = t;
			}
		}
		if (earliest === undefined) return;
		const delayMs = Math.max(25, earliest - this.now() + 5);
		this.cooldownWakeupTimer = setTimeout(() => {
			this.cooldownWakeupTimer = undefined;
			this.dispatchWaiters();
		}, delayMs);
		this.cooldownWakeupTimer.unref?.();
	}

	private dispatchWaiters(): void {
		let idx = 0;
		while (idx < this.waiters.length) {
			const waiter = this.waiters[idx]!;
			let eligible: string[];
			try {
				eligible = this.computeEligibleIds(waiter.role, waiter.opts);
			} catch (error) {
				if (this.earliestCooldownUntil(waiter.role, waiter.opts) !== undefined) {
					idx += 1;
					continue;
				}
				this.waiters.splice(idx, 1);
				waiter.cleanup();
				waiter.reject(error instanceof Error ? error : new Error(String(error)));
				continue;
			}
			const chosenId = this.pickFreeDriver(eligible, Boolean(waiter.opts.preferFastOrchestrator));
			if (!chosenId) {
				idx += 1;
				continue;
			}
			this.waiters.splice(idx, 1);
			waiter.cleanup();
			const waitedMs = Math.max(0, this.now() - waiter.enqueuedAt);
			waiter.resolve(this.grantSlot(chosenId, waitedMs));
		}
		this.scheduleCooldownWakeup();
	}

	async acquireForRole(role: Role, opts: AcquireOpts = {}): Promise<DriverPoolSelection> {
		if (opts.signal?.aborted) {
			throw new Error("Driver acquisition aborted");
		}
		let eligible: string[] | undefined;
		try {
			eligible = this.computeEligibleIds(role, opts);
		} catch (error) {
			// If at least one configured driver is only in temporary `cooldown` (not permanently `drained`),
			// wait cleanly for cooldown expiry rather than failing the run prematurely!
			if (this.earliestCooldownUntil(role, opts) === undefined) {
				throw error;
			}
		}
		if (eligible) {
			const immediate = this.pickFreeDriver(eligible, Boolean(opts.preferFastOrchestrator));
			if (immediate) {
				return this.grantSlot(immediate, 0);
			}
		}

		// All eligible drivers are currently at capacity or in temporary cooldown: enqueue on the single unified
		// pool waiter queue so whichever eligible driver frees a slot or exits cooldown first wakes this caller.
		return new Promise<DriverPoolSelection>((resolve, reject) => {
			const enqueuedAt = this.now();
			const onAbort = () => {
				const pos = this.waiters.indexOf(waiter);
				if (pos >= 0) this.waiters.splice(pos, 1);
				this.scheduleCooldownWakeup();
				reject(new Error("Driver acquisition aborted"));
			};
			const cleanup = () => {
				opts.signal?.removeEventListener("abort", onAbort);
			};
			const waiter: PoolWaiter = {
				role,
				opts,
				enqueuedAt,
				resolve,
				reject,
				cleanup,
			};
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			this.waiters.push(waiter);
			this.scheduleCooldownWakeup();
		});
	}

	reportQuotaError(driverId: string, error: QuotaErrorClass, runtime = this.attachedRuntime()): void {
		const record = this.states.get(driverId);
		if (!record) return;
		if (error.kind === "transient_rpm" || error.kind === "window_exhausted") {
			const scaled = this.governor.onRateLimit(driverId, error.kind);
			if (scaled && runtime) {
				runtime.bus.emit(runtime.runId, "governor.scaled", scaled);
			}
		}
		const { next, changed, emitted } = transitionQuotaRecord(record, { type: "quota_error", error, now: this.now() });
		if (!changed) {
			this.dispatchWaiters();
			return;
		}
		this.states.set(driverId, next);
		this.persistState(next, runtime);
		if (runtime) {
			if (emitted === "drained" && next.state === "drained") {
				runtime.bus.emit(runtime.runId, "quota.drained", { driverId, reason: next.reason });
			} else if (emitted === "cooldown" && next.state === "cooldown") {
				runtime.bus.emit(runtime.runId, "quota.cooldown", { driverId, until: next.cooldownUntil, reason: next.reason });
			}
		}
		this.dispatchWaiters();
	}

	reportTurnLatency(driverId: string, durationMs: number): void {
		if (!this.driverMap.has(driverId) || !Number.isFinite(durationMs) || durationMs <= 0) return;
		const prev = this.emaLatencyMs.get(driverId);
		const next = prev === undefined ? durationMs : prev * 0.6 + durationMs * 0.4;
		this.emaLatencyMs.set(driverId, next);
	}

	reportSuccess(driverId: string, runtime = this.attachedRuntime()): void {
		const record = this.states.get(driverId);
		if (!record) return;
		const scaled = this.governor.onSuccess(driverId);
		if (scaled && runtime) {
			runtime.bus.emit(runtime.runId, "governor.scaled", scaled);
		}
		const { next, changed } = transitionQuotaRecord(record, { type: "success", now: this.now() });
		if (changed) {
			this.states.set(driverId, next);
			this.persistState(next, runtime);
		}
		this.dispatchWaiters();
	}

	status(): QuotaDriverStatus[] {
		const waitingByDriver = new Map<string, number>();
		for (const waiter of this.waiters) {
			try {
				for (const id of this.computeEligibleIds(waiter.role, waiter.opts)) {
					waitingByDriver.set(id, (waitingByDriver.get(id) ?? 0) + 1);
				}
			} catch {
				// Ignore waiters with no currently healthy drivers.
			}
		}
		return [...this.driverMap.entries()].map(([driverId, entry]): QuotaDriverStatus => {
			this.isHealthy(driverId);
			const rec = this.states.get(driverId)!;
			const base = {
				driverId,
				kind: entry.driver.kind,
				running: entry.running,
				waiting: waitingByDriver.get(driverId) ?? 0,
				effectiveLimit: this.governor.effectiveLimit(driverId, entry.running),
			};
			switch (rec.state) {
				case "healthy":
					return { ...base, state: "healthy" };
				case "cooldown":
					return { ...base, state: "cooldown", cooldownUntil: rec.cooldownUntil };
				case "drained":
					return { ...base, state: "drained" };
				default:
					return assertNever(rec, "Unhandled ProviderQuotaRecord state");
			}
		});
	}

	private attachedRuntime(): QuotaRuntime | undefined {
		return this.bus && this.runId ? { bus: this.bus, runId: this.runId } : undefined;
	}

	private persistState(record: ProviderQuotaRecord, runtime = this.attachedRuntime()): void {
		runtime?.bus.store.put("quotas", { ...record, runId: runtime.runId });
	}
}
