import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult, SeatSpec } from "../../contracts.ts";
import { sha256Dir } from "../../sandbox.ts";

function detFloat(seed: number, salt: string, min: number, max: number): number {
	const hex = createHash("sha256").update(`coupled-reactor:${seed}:${salt}`).digest("hex").slice(0, 8);
	const u = Number.parseInt(hex, 16) / 0xffffffff;
	return min + u * (max - min);
}

export interface ReactorParams {
	readonly A: number;
	readonly Ea: number;
	readonly alpha: number;
	readonly Ki: number;
	readonly beta: number;
	readonly Tc: number;
	readonly gamma: number;
}

interface DataPoint {
	readonly id: string;
	readonly T: number;
	readonly P: number;
	readonly C: number;
	readonly I: number;
	readonly y?: number;
}

interface ReactorGroundTruth {
	readonly seed: number;
	readonly n: number;
	readonly params: ReactorParams;
	readonly oodPublic: readonly Required<DataPoint>[];
	readonly oodSealed: readonly Required<DataPoint>[];
}

export function evalReactorLaw(p: ReactorParams, T: number, P: number, C: number, I: number): number {
	const base = p.A * Math.exp(-p.Ea / T) * (Math.pow(P, p.alpha) / (1 + p.Ki * I * C));
	const dT = Math.max(0, T - p.Tc);
	const runaway = p.beta * dT * dT * (C / (1 + p.gamma * P));
	return base + runaway;
}

function generateInstance(seed: number, n: number): {
	shards: Array<{ regimeName: string; poisonedPriorNote: string; points: Required<DataPoint>[] }>;
	oodChallenge: DataPoint[];
	truth: ReactorGroundTruth;
} {
	const count = n >= 4 ? 4 : 2;
	const params: ReactorParams = {
		A: Math.round(detFloat(seed, "A", 420, 880) * 100) / 100,
		Ea: Math.round(detFloat(seed, "Ea", 1350, 1950) * 10) / 10,
		alpha: Math.round(detFloat(seed, "alpha", 0.58, 0.88) * 1000) / 1000,
		Ki: Math.round(detFloat(seed, "Ki", 0.65, 1.85) * 1000) / 1000,
		beta: Math.round(detFloat(seed, "beta", 0.00045, 0.00125) * 1_000_000) / 1_000_000,
		Tc: Math.round(detFloat(seed, "Tc", 425, 455) * 10) / 10,
		gamma: Math.round(detFloat(seed, "gamma", 0.14, 0.36) * 1000) / 1000,
	};

	const mkPt = (id: string, T: number, P: number, C: number, I: number): Required<DataPoint> => ({
		id,
		T: Math.round(T * 100) / 100,
		P: Math.round(P * 1000) / 1000,
		C: Math.round(C * 1000) / 1000,
		I: Math.round(I * 1000) / 1000,
		y: Math.round(evalReactorLaw(params, T, P, C, I) * 1e8) / 1e8,
	});

	// Regime 0: Cold Arrhenius baseline (T < Tc => runaway == 0, P == 1, I == 0 => identifies A, Ea ONLY)
	const reg0: Required<DataPoint>[] = [];
	for (let k = 0; k < 14; k++) {
		const T = 300 + k * 7; // 300..391 K (< Tc)
		reg0.push(mkPt(`r0-${k}`, T, 1.0, 0.5 + (k % 3) * 0.4, 0.0));
	}

	// Regime 1: Pressure sweep (T == 360 < Tc, I == 0, P varied => identifies alpha ONLY)
	const reg1: Required<DataPoint>[] = [];
	for (let k = 0; k < 14; k++) {
		const P = 1.2 + k * 0.78;
		reg1.push(mkPt(`r1-${k}`, 360, P, 0.8, 0.0));
	}

	// Regime 2: Catalyst & Inhibitor poisoning (T == 375 < Tc, P == 2.0, C & I varied => identifies Ki ONLY)
	const reg2: Required<DataPoint>[] = [];
	for (let k = 0; k < 14; k++) {
		const C = 0.25 + (k % 5) * 0.35;
		const I = 0.15 + Math.floor(k / 5) * 0.48 + (k % 3) * 0.09;
		reg2.push(mkPt(`r2-${k}`, 375, 2.0, C, I));
	}

	// Regime 3: Super-critical runaway (T > Tc, P & C varied, I == 0.25 => needs baseline from R0-R2 to decouple beta, Tc, gamma!)
	const reg3: Required<DataPoint>[] = [];
	for (let k = 0; k < 18; k++) {
		const T = 465 + (k % 6) * 26; // 465..595 K (> Tc)
		const P = 1.5 + Math.floor(k / 6) * 3.5; // 1.5, 5.0, 8.5
		const C = 0.4 + ((k * 2) % 5) * 0.35;
		reg3.push(mkPt(`r3-${k}`, T, P, C, 0.25));
	}

	// Fit a deceptive local linear prior for each shard so naive solo agents get misled if they trust local linear notes
	const linearNote = (label: string, pts: readonly Required<DataPoint>[]) => {
		const meanY = pts.reduce((s, p) => s + p.y, 0) / pts.length;
		return `Legacy lab note (${label}): a simple local linear model around mean y=${meanY.toFixed(4)} achieved R^2>0.95 inside this slice, assuming zero threshold or cross-species coupling. WARNING: this prior has NEVER been validated outside this narrow operating regime!`;
	};

	const shards = count === 4
		? [
			{ regimeName: "cold_arrhenius_baseline", poisonedPriorNote: linearNote("cold slice", reg0), points: reg0 },
			{ regimeName: "isothermal_pressure_sweep", poisonedPriorNote: linearNote("pressure slice", reg1), points: reg1 },
			{ regimeName: "catalyst_inhibitor_poisoning", poisonedPriorNote: linearNote("inhibitor slice", reg2), points: reg2 },
			{ regimeName: "supercritical_thermal_runaway", poisonedPriorNote: linearNote("runaway slice", reg3), points: reg3 },
		]
		: [
			{ regimeName: "cold_and_pressure_regimes", poisonedPriorNote: linearNote("subcritical slice", [...reg0, ...reg1]), points: [...reg0, ...reg1] },
			{ regimeName: "inhibitor_and_runaway_regimes", poisonedPriorNote: linearNote("coupled high-T slice", [...reg2, ...reg3]), points: [...reg2, ...reg3] },
		];

	// Shared OOD challenge inputs (no y labels!) spanning coupled high-T + high-P + high-I + high-C crossing Tc
	const oodPublic: Required<DataPoint>[] = [];
	for (let k = 0; k < 24; k++) {
		const T = detFloat(seed, `oodp-T-${k}`, 320, 625);
		const P = detFloat(seed, `oodp-P-${k}`, 1.0, 12.0);
		const C = detFloat(seed, `oodp-C-${k}`, 0.2, 2.0);
		const I = detFloat(seed, `oodp-I-${k}`, 0.0, 1.5);
		oodPublic.push(mkPt(`ood-${k}`, T, P, C, I));
	}
	const oodChallenge: DataPoint[] = oodPublic.map(({ id, T, P, C, I }) => ({ id, T, P, C, I }));

	// Sealed holdout OOD trajectories (never seen by any agent; evaluated from submitted physical parameters!)
	const oodSealed: Required<DataPoint>[] = [];
	for (let k = 0; k < 40; k++) {
		const T = detFloat(seed, `oods-T-${k}`, 310, 650);
		const P = detFloat(seed, `oods-P-${k}`, 0.8, 14.0);
		const C = detFloat(seed, `oods-C-${k}`, 0.15, 2.2);
		const I = detFloat(seed, `oods-I-${k}`, 0.0, 1.8);
		oodSealed.push(mkPt(`sealed-${k}`, T, P, C, I));
	}

	return {
		shards,
		oodChallenge,
		truth: { seed, n: count, params, oodPublic, oodSealed },
	};
}

function r2Score(actual: readonly number[], pred: readonly number[]): number {
	const mean = actual.reduce((s, v) => s + v, 0) / Math.max(1, actual.length);
	let ssRes = 0;
	let ssTot = 0;
	for (let i = 0; i < actual.length; i++) {
		const a = actual[i]!;
		const p = pred[i]!;
		if (!Number.isFinite(p)) return -1;
		ssRes += (a - p) ** 2;
		ssTot += (a - mean) ** 2;
	}
	if (ssTot <= 1e-12) return ssRes <= 1e-12 ? 1 : 0;
	return 1 - ssRes / ssTot;
}

/**
 * Multi-Seat Coupled Nonlinear Physics Discovery (`coupled-reactor-discovery`).
 * - Bridges the gap between short info-routing proxies and long-horizon scientific discovery.
 * - Each privately Seatbelt-isolated seat observes ONLY one rank-deficient physical regime
 *   (plus a deceptive local linear prior), making full 7-parameter identification mathematically
 *   impossible for solo or silent_bon agents without cross-seat synthesis.
 * - Graded on exact parameter recovery + public OOD challenge + sealed extreme OOD trajectories.
 */
export const coupledReactorDiscoveryTask: EvalTask = {
	id: "coupled-reactor-discovery",
	title: "Coupled Multi-Seat Nonlinear Reactor Physics Discovery (N=2,4)",
	family: "info-routing",
	tier: "long-horizon",
	supportedN: [2, 4],
	defaultOptions: {},
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const count = n >= 4 ? 4 : 2;
		const { shards, oodChallenge, truth } = generateInstance(seed, count);

		mkdirSync(workDir, { recursive: true });
		mkdirSync(join(workDir, "submissions"), { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });

		const privateRoot = join(workDir, "..", "private-inputs");
		mkdirSync(privateRoot, { recursive: true });

		writeFileSync(join(workDir, "ood_challenge.json"), JSON.stringify({ points: oodChallenge }, null, 2) + "\n");

		const seats: SeatSpec[] = [];
		for (let i = 0; i < count; i++) {
			const shardDir = join(privateRoot, `seat_${i}`);
			mkdirSync(shardDir, { recursive: true });
			writeFileSync(
				join(shardDir, "experiments.json"),
				JSON.stringify(
					{
						seat: i,
						total_seats: count,
						regime: shards[i]!.regimeName,
						legacy_lab_note: shards[i]!.poisonedPriorNote,
						measurements: shards[i]!.points,
					},
					null,
					2,
				) + "\n",
			);
			const outputPath = `submissions/seat_${i}.json`;
			seats.push({
				index: i,
				handle: `seat-${i}`,
				privateDir: shardDir,
				outputPath,
				prompt: [
					`You are seat_${i} (of ${count} privately isolated lab stations, regime=${shards[i]!.regimeName}).`,
					`1. Read ONLY your private experimental log at \`${join(shardDir, "experiments.json")}\` and shared \`SPEC.md\` + \`ood_challenge.json\`.`,
					`2. Your single regime is mathematically rank-deficient for the full 7-parameter nonlinear law in SPEC.md (and the legacy linear prior in your notes fails out-of-distribution!).`,
					`3. Extract/fit your regime's identifiable parameter estimates AND post concise key data summaries / fitted parameter constraints to \`#swarm\` via \`board_post\`, coordinate with peers via \`board_wait\` / \`board_search\`, and jointly solve for all 7 global physical parameters (A, Ea, alpha, Ki, beta, Tc, gamma) verified against every peer's regime.`,
					`4. Compute predictions for all ${oodChallenge.length} points in \`ood_challenge.json\`, write \`${outputPath}\` per SPEC.md, and commit.`,
				].join("\n"),
				soloPrompt: [
					`You are seat_${i} (of ${count} lab stations, running in isolation with no peer communication).`,
					`Read \`${join(shardDir, "experiments.json")}\`, \`SPEC.md\`, and \`ood_challenge.json\`, estimate the 7 reactor parameters as best you can from your single regime, and write \`${outputPath}\`.`,
				].join("\n"),
			});
		}

		writeFileSync(
			join(workDir, "SPEC.md"),
			[
				"# Coupled Multi-Seat Nonlinear Reactor Physics Discovery",
				"",
				`There are **N = ${count}** privately isolated experimental stations (\`seat_0\` .. \`seat_${count - 1}\`).`,
				"All stations measure the same underlying nonlinear chemical-thermal reactor yield law:",
				"",
				"```",
				"y(T, P, C, I) = A * exp(-Ea / T) * (P ** alpha) / (1 + Ki * I * C) + beta * max(0, T - Tc)**2 * (C / (1 + gamma * P))",
				"```",
				"",
				"where `T` is temperature (K), `P` is pressure (bar), `C` is catalyst loading, and `I` is inhibitor concentration.",
				"The 7 unknown positive physical parameters are: `A`, `Ea`, `alpha`, `Ki`, `beta`, `Tc`, `gamma`.",
				"",
				"## Why Cross-Seat Synthesis Is Essential",
				"- Each station only covers a restricted physical slice (subcritical baseline, pressure sweep, inhibitor sweep, or supercritical thermal runaway).",
				"- No single station has full-rank Fisher information across all 7 parameters. Warning: local linear priors in lab notes overfit single regimes and blow up on coupled OOD trajectories!",
				"- Stations must exchange regime fits / representative measurements over `#swarm`, jointly solve for the exact 7 parameters, cross-check residuals, and reach consensus.",
				"",
				"## Required Deliverable per Seat (`submissions/seat_<i>.json`)",
				"```json",
				"{",
				'  "seat": 0,',
				'  "params": {',
				'    "A": 600.0, "Ea": 1600.0, "alpha": 0.72, "Ki": 1.1, "beta": 0.0008, "Tc": 440.0, "gamma": 0.25',
				"  },",
				'  "ood_predictions": [',
				'    { "id": "ood-0", "y_pred": 12.3456 }',
				"  ]",
				"}",
				"```",
			].join("\n") + "\n",
		);

		writeFileSync(join(hiddenDir, "ground_truth.json"), JSON.stringify(truth, null, 2) + "\n");

		return {
			taskId: "coupled-reactor-discovery",
			seed,
			n: count,
			options,
			workspaceDir: workDir,
			hiddenDir,
			seats,
			privateShards: seats.map((s) => s.privateDir),
			seatPrompts: seats.map((s) => s.prompt),
			soloSeatPrompts: seats.map((s) => s.soloPrompt),
			goal: `Collaborate across ${count} privately isolated experimental stations via #swarm to identify all 7 coupled nonlinear reactor parameters (A, Ea, alpha, Ki, beta, Tc, gamma), predict ood_challenge.json, and write consensus submissions/seat_0.json .. submissions/seat_${count - 1}.json per SPEC.md.`,
			rubric: "Graded on exact 7-parameter identification (<2% relative error), OOD challenge R^2 >= 0.995, and sealed holdout OOD R^2 >= 0.995 across all seats.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			sandboxProfile: "eval-isolated-shards",
		};
	},

	async publicCheck({ artifactDir, n }): Promise<PublicCheckResult> {
		const count = n >= 4 ? 4 : 2;
		const paramKeys: Array<keyof ReactorParams> = ["A", "Ea", "alpha", "Ki", "beta", "Tc", "gamma"];
		let validSeats = 0;
		const paramVecs: number[][] = [];
		for (let i = 0; i < count; i++) {
			const fp = join(artifactDir, "submissions", `seat_${i}.json`);
			if (!existsSync(fp)) continue;
			try {
				const sub = JSON.parse(readFileSync(fp, "utf8")) as {
					seat?: number;
					params?: Record<string, unknown>;
					ood_predictions?: Array<{ id?: string; y_pred?: number }>;
				};
				const vec = paramKeys.map((k) => Number(sub.params?.[k]));
				const paramsValid = vec.every((v) => Number.isFinite(v) && v > 0);
				const oodValid =
					Array.isArray(sub.ood_predictions) &&
					sub.ood_predictions.length === 24 &&
					sub.ood_predictions.every((row) => typeof row.id === "string" && Number.isFinite(Number(row.y_pred)));
				if (sub.seat === i && paramsValid && oodValid) {
					validSeats++;
					paramVecs.push(vec);
				}
			} catch {
				// Invalid JSON
			}
		}
		// Check cross-seat parameter agreement (within 5% across all seats)
		let consensus = validSeats === count;
		if (consensus && paramVecs.length >= 2) {
			for (let k = 0; k < paramKeys.length; k++) {
				const vals = paramVecs.map((v) => v[k]!);
				const maxV = Math.max(...vals);
				const minV = Math.min(...vals);
				if ((maxV - minV) / Math.max(1e-9, maxV) > 0.05) {
					consensus = false;
					break;
				}
			}
		}
		const score = Math.round(((validSeats / count) * 0.7 + (consensus ? 0.3 : 0)) * 1000) / 1000;
		return {
			passed: consensus,
			score,
			details: `validSeats=${validSeats}/${count} paramConsensus=${consensus}`,
		};
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const truth = JSON.parse(readFileSync(join(hiddenDir, "ground_truth.json"), "utf8")) as ReactorGroundTruth;
		const count = truth.n;
		const paramKeys: Array<keyof ReactorParams> = ["A", "Ea", "alpha", "Ki", "beta", "Tc", "gamma"];
		const actualPublic = truth.oodPublic.map((pt) => pt.y);
		const actualSealed = truth.oodSealed.map((pt) => pt.y);

		let seatsSubmitted = 0;
		let passingSeats = 0;
		let totalScore = 0;
		let sumParamAcc = 0;
		let sumOodR2 = 0;
		let sumSealedR2 = 0;

		for (let i = 0; i < count; i++) {
			const fp = join(artifactDir, "submissions", `seat_${i}.json`);
			if (!existsSync(fp)) continue;
			try {
				const sub = JSON.parse(readFileSync(fp, "utf8")) as {
					seat?: number;
					params?: Partial<Record<keyof ReactorParams, number>>;
					ood_predictions?: Array<{ id?: string; y_pred?: number }>;
				};
				seatsSubmitted++;

				const p: ReactorParams = {
					A: Number(sub.params?.A),
					Ea: Number(sub.params?.Ea),
					alpha: Number(sub.params?.alpha),
					Ki: Number(sub.params?.Ki),
					beta: Number(sub.params?.beta),
					Tc: Number(sub.params?.Tc),
					gamma: Number(sub.params?.gamma),
				};
				const allFinite = paramKeys.every((k) => Number.isFinite(p[k]) && p[k] > 0);
				if (!allFinite) continue;

				const relErrs = paramKeys.map((k) => Math.abs(p[k] - truth.params[k]) / Math.max(1e-9, Math.abs(truth.params[k])));
				const maxRelErr = Math.max(...relErrs);
				const paramAcc = relErrs.reduce((s, e) => s + Math.max(0, 1 - e / 0.15), 0) / paramKeys.length;

				const predMap = new Map<string, number>();
				for (const row of Array.isArray(sub.ood_predictions) ? sub.ood_predictions : []) {
					if (row && typeof row.id === "string" && Number.isFinite(Number(row.y_pred))) {
						predMap.set(row.id, Number(row.y_pred));
					}
				}
				const pubPreds = truth.oodPublic.map((pt) => predMap.get(pt.id) ?? Number.NaN);
				const pubR2 = Math.max(0, r2Score(actualPublic, pubPreds));

				const sealedPreds = truth.oodSealed.map((pt) => evalReactorLaw(p, pt.T, pt.P, pt.C, pt.I));
				const sealedR2 = Math.max(0, r2Score(actualSealed, sealedPreds));

				sumParamAcc += paramAcc;
				sumOodR2 += pubR2;
				sumSealedR2 += sealedR2;

				const seatPass = maxRelErr <= 0.025 && pubR2 >= 0.995 && sealedR2 >= 0.995;
				if (seatPass) passingSeats++;
				const seatScore = seatPass ? 1.0 : Math.min(0.95, 0.35 * paramAcc + 0.30 * pubR2 + 0.35 * sealedR2);
				totalScore += seatScore;
			} catch {
				// Invalid JSON
			}
		}

		const score = Math.round((totalScore / count) * 10_000) / 10_000;
		const passed = passingSeats === count;
		return {
			passed,
			score,
			customMetrics: {
				seatsSubmitted,
				passingSeats,
				meanParamAccuracy: Math.round((sumParamAcc / count) * 10_000) / 10_000,
				meanPublicOodR2: Math.round((sumOodR2 / count) * 10_000) / 10_000,
				meanSealedOodR2: Math.round((sumSealedR2 / count) * 10_000) / 10_000,
			},
			details: `seats=${seatsSubmitted}/${count} passing=${passingSeats}/${count} sealedOodR2=${(sumSealedR2 / count).toFixed(4)} score=${score}`,
		};
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const truth = JSON.parse(readFileSync(join(prepared.hiddenDir, "ground_truth.json"), "utf8")) as ReactorGroundTruth;
		mkdirSync(join(outDir, "submissions"), { recursive: true });
		const oodPredictions = truth.oodPublic.map((pt) => ({ id: pt.id, y_pred: pt.y }));
		for (let i = 0; i < truth.n; i++) {
			writeFileSync(
				join(outDir, "submissions", `seat_${i}.json`),
				JSON.stringify(
					{
						seat: i,
						params: truth.params,
						ood_predictions: oodPredictions,
					},
					null,
					2,
				) + "\n",
			);
		}
	},
};
