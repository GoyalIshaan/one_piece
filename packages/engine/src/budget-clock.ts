import { assertNever } from "@one-piece/core";

type BudgetClockState =
	| { readonly phase: "unbounded" }
	| {
		readonly phase: "active";
		readonly reserveTimer: ReturnType<typeof setTimeout>;
		readonly hardTimer: ReturnType<typeof setTimeout>;
		readonly reserveDeadlineMs: number;
		readonly hardDeadlineMs: number;
	}
	| {
		readonly phase: "paused";
		readonly remainingReserveMs: number;
		readonly remainingHardMs: number;
	}
	| { readonly phase: "expired" }
	| { readonly phase: "disposed" };

export interface BudgetClockControllerOptions {
	readonly startedAt: number;
	readonly reservePct: number;
	readonly wallSeconds?: number;
	readonly activeSeconds?: number;
	readonly closeoutGraceMs: number;
	readonly onClosingReserve: (reason: string, reservePct: number) => void;
	readonly onHardLimit: (reason: string) => void;
	readonly onCloseoutGraceExpired: (reason: string) => void;
}

/**
 * Dual budget clock controller managing both wall-clock and wait-excluded active-runtime budgets,
 * including human pause/resume, provider-wait pause, parked-wait accounting, and closeout grace timers.
 */
export class BudgetClockController {
	private readonly startedAt: number;
	private readonly reservePct: number;
	readonly wallSeconds?: number;
	readonly activeSeconds?: number;
	private readonly closeoutGraceMs: number;
	private readonly onClosingReserve: (reason: string, reservePct: number) => void;
	private readonly onHardLimit: (reason: string) => void;
	private readonly onCloseoutGraceExpired: (reason: string) => void;

	private wallBudgetState: BudgetClockState = { phase: "unbounded" };
	private activeBudgetState: BudgetClockState = { phase: "unbounded" };
	private closeoutArmed = false;
	private closeoutGraceTimer?: ReturnType<typeof setTimeout>;

	private activeTurnCount = 0;
	private parkedTurnCount = 0;
	private waitingForProviderCount = 0;
	private humanPaused = false;
	private waitPausedSinceMs?: number;
	private totalWaitPausedMs = 0;
	totalProviderWaitedMs = 0;
	totalParkedWaitMs = 0;
	totalWorkerActiveMs = 0;

	constructor(opts: BudgetClockControllerOptions) {
		this.startedAt = opts.startedAt;
		this.reservePct = opts.reservePct;
		this.wallSeconds = opts.wallSeconds;
		this.activeSeconds = opts.activeSeconds;
		this.closeoutGraceMs = opts.closeoutGraceMs;
		this.onClosingReserve = opts.onClosingReserve;
		this.onHardLimit = opts.onHardLimit;
		this.onCloseoutGraceExpired = opts.onCloseoutGraceExpired;

		if (this.wallSeconds && this.wallSeconds > 0) {
			const reserveMs = Math.max(1_000, Math.floor(this.wallSeconds * (1 - this.reservePct) * 1000));
			const hardMs = Math.max(reserveMs + 1_000, Math.ceil(this.wallSeconds * 1000));
			this.armBudgetClock("wall", reserveMs, hardMs);
		}
		if (this.activeSeconds && this.activeSeconds > 0) {
			const reserveMs = Math.max(1_000, Math.floor(this.activeSeconds * (1 - this.reservePct) * 1000));
			const hardMs = Math.max(reserveMs + 1_000, Math.ceil(this.activeSeconds * 1000));
			this.armBudgetClock("active", reserveMs, hardMs);
		}
	}

	private armBudgetClock(clock: "wall" | "active", reserveMs: number, hardMs: number): void {
		const now = Date.now();
		const safeReserve = Math.max(50, reserveMs);
		const safeHard = Math.max(safeReserve + 50, hardMs);
		const getState = () => (clock === "wall" ? this.wallBudgetState : this.activeBudgetState);
		const reserveReason = clock === "wall" ? "Wall-clock reserve reached" : "Active runtime reserve reached";
		const hardReason = clock === "wall"
			? `Wall-clock limit (${this.wallSeconds}s) exceeded`
			: `Active runtime limit (${this.activeSeconds}s) exceeded`;

		const reserveTimer = setTimeout(() => {
			if (getState().phase !== "active") return;
			this.onClosingReserve(reserveReason, this.reservePct);
		}, safeReserve);
		reserveTimer.unref?.();

		const hardTimer = setTimeout(() => {
			if (getState().phase !== "active") return;
			this.onHardLimit(hardReason);
		}, safeHard);
		hardTimer.unref?.();

		const nextState: BudgetClockState = {
			phase: "active",
			reserveTimer,
			hardTimer,
			reserveDeadlineMs: now + safeReserve,
			hardDeadlineMs: now + safeHard,
		};
		if (clock === "wall") this.wallBudgetState = nextState;
		else this.activeBudgetState = nextState;
	}

	private pauseBudgetClock(clock: "wall" | "active"): void {
		const state = clock === "wall" ? this.wallBudgetState : this.activeBudgetState;
		if (state.phase !== "active") return;
		const now = Date.now();
		clearTimeout(state.reserveTimer);
		clearTimeout(state.hardTimer);
		const remainingReserveMs = Math.max(50, state.reserveDeadlineMs - now);
		const remainingHardMs = Math.max(remainingReserveMs + 50, state.hardDeadlineMs - now);
		const paused: BudgetClockState = { phase: "paused", remainingReserveMs, remainingHardMs };
		if (clock === "wall") this.wallBudgetState = paused;
		else this.activeBudgetState = paused;
	}

	private resumeBudgetClock(clock: "wall" | "active"): void {
		const state = clock === "wall" ? this.wallBudgetState : this.activeBudgetState;
		if (state.phase !== "paused") return;
		this.armBudgetClock(clock, state.remainingReserveMs, state.remainingHardMs);
	}

	setHumanPaused(paused: boolean): void {
		this.humanPaused = paused;
		if (paused) this.pauseBudgetClock("wall");
		else this.resumeBudgetClock("wall");
		this.syncActiveClockPauseState();
	}

	syncActiveClockPauseState(): void {
		const effectiveActiveTurns = Math.max(0, this.activeTurnCount - this.parkedTurnCount);
		const shouldPauseActive = this.humanPaused || (effectiveActiveTurns === 0 && this.waitingForProviderCount > 0);
		if (shouldPauseActive && this.waitPausedSinceMs === undefined) {
			this.waitPausedSinceMs = Date.now();
			this.pauseBudgetClock("active");
		} else if (!shouldPauseActive && this.waitPausedSinceMs !== undefined) {
			this.totalWaitPausedMs += Math.max(0, Date.now() - this.waitPausedSinceMs);
			this.waitPausedSinceMs = undefined;
			this.resumeBudgetClock("active");
		}
	}

	expireAndArmCloseoutGrace(closeoutAborted: boolean): void {
		if (this.wallBudgetState.phase === "active") {
			clearTimeout(this.wallBudgetState.reserveTimer);
			clearTimeout(this.wallBudgetState.hardTimer);
			this.wallBudgetState = { phase: "expired" };
		} else if (this.wallBudgetState.phase === "paused") {
			this.wallBudgetState = { phase: "expired" };
		}
		if (this.activeBudgetState.phase === "active") {
			clearTimeout(this.activeBudgetState.reserveTimer);
			clearTimeout(this.activeBudgetState.hardTimer);
			this.activeBudgetState = { phase: "expired" };
		} else if (this.activeBudgetState.phase === "paused") {
			this.activeBudgetState = { phase: "expired" };
		}
		if (!this.closeoutArmed && !closeoutAborted) {
			this.closeoutArmed = true;
			this.closeoutGraceTimer = setTimeout(() => {
				this.onCloseoutGraceExpired(`Closeout grace (${this.closeoutGraceMs}ms) exceeded`);
			}, Math.max(1_000, this.closeoutGraceMs));
			this.closeoutGraceTimer.unref?.();
		}
	}

	async trackProviderWait<T>(fn: () => Promise<T>): Promise<T> {
		const t0 = Date.now();
		this.waitingForProviderCount += 1;
		this.syncActiveClockPauseState();
		try {
			return await fn();
		} finally {
			this.totalProviderWaitedMs += Math.max(0, Date.now() - t0);
			this.waitingForProviderCount = Math.max(0, this.waitingForProviderCount - 1);
			this.syncActiveClockPauseState();
		}
	}

	onTurnStarted(): void {
		this.activeTurnCount += 1;
		this.syncActiveClockPauseState();
	}

	onTurnEnded(execMs: number): void {
		this.totalWorkerActiveMs += execMs;
		this.activeTurnCount = Math.max(0, this.activeTurnCount - 1);
		this.syncActiveClockPauseState();
	}

	onTurnParked(): void {
		this.parkedTurnCount += 1;
		this.syncActiveClockPauseState();
	}

	onTurnUnparked(parkedDeltaMs: number): void {
		this.totalParkedWaitMs += parkedDeltaMs;
		this.parkedTurnCount = Math.max(0, this.parkedTurnCount - 1);
		this.syncActiveClockPauseState();
	}

	activeElapsedMs(): number {
		const liveWaitPause = this.waitPausedSinceMs !== undefined ? Math.max(0, Date.now() - this.waitPausedSinceMs) : 0;
		return Math.max(0, Date.now() - this.startedAt - this.totalWaitPausedMs - liveWaitPause);
	}

	remainingWallMs(controlPausedMs: number): number | undefined {
		if (!this.wallSeconds || this.wallSeconds <= 0) return undefined;
		const wallElapsedMs = Math.max(0, Date.now() - this.startedAt - controlPausedMs);
		return Math.max(0, Math.floor(this.wallSeconds * 1000 - wallElapsedMs));
	}

	remainingActiveMs(): number | undefined {
		if (!this.activeSeconds || this.activeSeconds <= 0) return undefined;
		return Math.max(0, Math.floor(this.activeSeconds * 1000 - this.activeElapsedMs()));
	}

	private disposeClockState(state: BudgetClockState, label: string): BudgetClockState {
		switch (state.phase) {
			case "active":
				clearTimeout(state.reserveTimer);
				clearTimeout(state.hardTimer);
				break;
			case "paused":
			case "unbounded":
			case "expired":
			case "disposed":
				break;
			default:
				assertNever(state, `Unhandled ${label}`);
		}
		return { phase: "disposed" };
	}

	dispose(): void {
		this.wallBudgetState = this.disposeClockState(this.wallBudgetState, "wallBudgetState");
		this.activeBudgetState = this.disposeClockState(this.activeBudgetState, "activeBudgetState");
		if (this.closeoutGraceTimer) {
			clearTimeout(this.closeoutGraceTimer);
			this.closeoutGraceTimer = undefined;
		}
	}
}
