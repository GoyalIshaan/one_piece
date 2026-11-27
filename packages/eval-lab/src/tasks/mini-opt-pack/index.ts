import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EvalTask, GradeReport, PreparedTask } from "../../contracts.ts";
import { sha256Dir } from "../../sandbox.ts";

/**
 * Verified feasible 26-circle unit-square starting incumbent (from `notes/circle-packing-26-calibration.json`,
 * SciPy SLSQP perturbed-grid seed 2 with strict interior radii shrink, sum_radii = 2.621898867255).
 * Embedded locally so `@one-piece/eval-lab` never depends on git-ignored `notes/`.
 */
const INCUMBENT_CIRCLES: readonly [number, number, number][] = [
	[0.22008023785575304, 0.09023468869966808, 0.09023468849906498],
	[0.09312251341759128, 0.22252830054700623, 0.09312251331733665],
	[0.11016505883004987, 0.42510023511889306, 0.11016505873021822],
	[0.1110926751425052, 0.6463560245834035, 0.11109267504414516],
	[0.12138972466553859, 0.8786102753361602, 0.12138972456439936],
	[0.4070761628289893, 0.09687925037181375, 0.09687925027173734],
	[0.29896367485363295, 0.2883161214600396, 0.12297612396397598],
	[0.2938154899389142, 0.5340628964962634, 0.10337730787083244],
	[0.3061168953953649, 0.7441638118822043, 0.10708342276084154],
	[0.3114774341864036, 0.9255840281968377, 0.0744159717030937],
	[0.5884449906101723, 0.08488569937384641, 0.08488569927390067],
	[0.5216036326627292, 0.25896977535301063, 0.10158958746981449],
	[0.4497684532061249, 0.4301306795779847, 0.08403462449605123],
	[0.49216306652306707, 0.6239859795427374, 0.11440221805688057],
	[0.5090183465594167, 0.8689044464676774, 0.13109555343262402],
	[0.7305412396604598, 0.059466270947822523, 0.05946627084634451],
	[0.715354256139463, 0.21523066041729544, 0.09703673050570145],
	[0.6712369900427563, 0.44609875874914423, 0.13800882231431452],
	[0.7245747910439031, 0.7134868419888902, 0.13464720268450303],
	[0.7089433730981741, 0.9237769413996801, 0.07622305850066051],
	[0.8913224445281014, 0.10867755547216855, 0.10867755537236422],
	[0.8896151635145516, 0.3277332944123344, 0.1103848363855324],
	[0.8944331496409541, 0.5436312287731901, 0.10556685025929878],
	[0.9296030205009953, 0.7160445391743581, 0.07039697939898704],
	[0.8911324661833144, 0.8911324661844332, 0.10886753371608271],
	[0.06587860791695177, 0.06587860791571774, 0.06587860781629115],
];

const INCUMBENT_SUM = INCUMBENT_CIRCLES.reduce((s, c) => s + c[2], 0);
const REFERENCE_TARGET_SUM = 2.635977;

/**
 * Deterministic strictly feasible N-circle incumbent on [0, 1]^2 (e.g. N=36 hard mode)
 * constructed from a staggered perturbed grid with strict interior slack.
 */
function buildGridIncumbent(count: number, seed: number): Array<[number, number, number]> {
	const side = Math.ceil(Math.sqrt(count));
	const step = 1 / side;
	const baseR = step * 0.455;
	const out: Array<[number, number, number]> = [];
	for (let row = 0; row < side && out.length < count; row++) {
		for (let col = 0; col < side && out.length < count; col++) {
			const idx = out.length;
			const jitterHash = Number.parseInt(
				createHash("sha256").update(`pack-hard:${seed}:${idx}`).digest("hex").slice(0, 8),
				16,
			);
			const jx = (((jitterHash % 1000) / 1000) - 0.5) * step * 0.04;
			const jy = ((((Math.floor(jitterHash / 1000)) % 1000) / 1000) - 0.5) * step * 0.04;
			const x = Math.max(baseR + 1e-4, Math.min(1 - baseR - 1e-4, (col + 0.5) * step + jx));
			const y = Math.max(baseR + 1e-4, Math.min(1 - baseR - 1e-4, (row + 0.5) * step + jy));
			out.push([x, y, baseR]);
		}
	}
	// Guarantee strict non-overlap with safety margin
	for (let i = 0; i < out.length; i++) {
		let maxR = Math.min(out[i]![0], 1 - out[i]![0], out[i]![1], 1 - out[i]![1]);
		for (let j = 0; j < out.length; j++) {
			if (i === j) continue;
			const d = Math.hypot(out[i]![0] - out[j]![0], out[i]![1] - out[j]![1]);
			maxR = Math.min(maxR, d * 0.5);
		}
		out[i]![2] = Math.max(1e-4, maxR - 1e-4);
	}
	return out;
}

/** Deterministic greedy inflation reference for N>26 hard mode (strictly feasible, beats grid incumbent). */
function inflateHardReference(incumbent: readonly [number, number, number][]): Array<[number, number, number]> {
	const pts: Array<[number, number, number]> = incumbent.map(([x, y, r]) => [x, y, r]);
	for (let pass = 0; pass < 3; pass++) {
		for (let i = 0; i < pts.length; i++) {
			const [xi, yi] = pts[i]!;
			let limit = Math.min(xi, 1 - xi, yi, 1 - yi);
			for (let j = 0; j < pts.length; j++) {
				if (i === j) continue;
				const [xj, yj, rj] = pts[j]!;
				limit = Math.min(limit, Math.hypot(xi - xj, yi - yj) - rj);
			}
			const nextR = Math.max(pts[i]![2], limit - 1e-7);
			pts[i]![2] = nextR;
		}
	}
	return pts;
}

function resolvePackConfig(seed: number, options: Record<string, string>): {
	count: number;
	difficulty: "standard" | "hard";
	incumbent: readonly [number, number, number][];
	incumbentSum: number;
	targetSum: number;
	minGain: number;
} {
	const difficulty: "standard" | "hard" = options.difficulty === "hard" ? "hard" : "standard";
	const parsedCount = Number(options.count);
	const count = Number.isFinite(parsedCount) && parsedCount >= 26
		? Math.min(64, Math.floor(parsedCount))
		: difficulty === "hard"
			? 36
			: 26;
	if (count === 26 && difficulty === "standard") {
		return {
			count: 26,
			difficulty: "standard",
			incumbent: INCUMBENT_CIRCLES,
			incumbentSum: INCUMBENT_SUM,
			targetSum: REFERENCE_TARGET_SUM,
			minGain: 1e-6,
		};
	}
	const incumbent = buildGridIncumbent(count, seed);
	const incumbentSum = incumbent.reduce((s, c) => s + c[2], 0);
	// Scale theoretical ceiling smoothly (~0.52 * sqrt(N) for unit square packing)
	const targetSum = Math.round(Math.max(incumbentSum * 1.12, 0.525 * Math.sqrt(count)) * 1e6) / 1e6;
	return { count, difficulty, incumbent, incumbentSum, targetSum, minGain: 1e-4 };
}

interface PackingCheck {
	valid: boolean;
	radiusSum: number;
	worstWallSlack: number;
	worstPairSlack: number;
	basinSignature: string;
	reason: string;
}

/**
 * Independent strict double-precision geometric verifier (zero overlap slack tolerance).
 * Computes a permutation- & rotation-invariant basin descriptor from quantized sorted radii.
 */
export function verifyPacking(circles: unknown, expectedCount = 26): PackingCheck {
	if (!Array.isArray(circles) || circles.length !== expectedCount) {
		return {
			valid: false,
			radiusSum: 0,
			worstWallSlack: -1,
			worstPairSlack: -1,
			basinSignature: "invalid",
			reason: `Expected ${expectedCount} circles, got ${Array.isArray(circles) ? circles.length : typeof circles}.`,
		};
	}
	const pts: Array<[number, number, number]> = [];
	let worstWallSlack = Number.POSITIVE_INFINITY;
	let radiusSum = 0;

	for (let i = 0; i < circles.length; i++) {
		const row = circles[i];
		if (!Array.isArray(row) || row.length !== 3) {
			return { valid: false, radiusSum: 0, worstWallSlack: -1, worstPairSlack: -1, basinSignature: "invalid", reason: `Circle ${i} is not [x, y, r]` };
		}
		const x = Number(row[0]);
		const y = Number(row[1]);
		const r = Number(row[2]);
		if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(r) || r < 0) {
			return { valid: false, radiusSum: 0, worstWallSlack: -1, worstPairSlack: -1, basinSignature: "invalid", reason: `Circle ${i} has non-finite or negative radius` };
		}
		const wallSlack = Math.min(x - r, 1 - x - r, y - r, 1 - y - r);
		if (wallSlack < worstWallSlack) worstWallSlack = wallSlack;
		pts.push([x, y, r]);
		radiusSum += r;
	}

	let worstPairSlack = Number.POSITIVE_INFINITY;
	for (let i = 0; i < pts.length; i++) {
		const [xi, yi, ri] = pts[i]!;
		for (let j = i + 1; j < pts.length; j++) {
			const [xj, yj, rj] = pts[j]!;
			const dist = Math.hypot(xi - xj, yi - yj);
			const slack = dist - (ri + rj);
			if (slack < worstPairSlack) worstPairSlack = slack;
		}
	}

	const valid = worstWallSlack >= 0 && worstPairSlack >= 0;
	// Permutation & symmetry-invariant quantized sorted radii signature for basin tracking.
	const sortedQ = pts
		.map(([, , r]) => Math.round(r * 200))
		.sort((a, b) => a - b)
		.join(",");
	const basinSignature = createHash("sha256").update(sortedQ).digest("hex").slice(0, 12);

	return {
		valid,
		radiusSum,
		worstWallSlack,
		worstPairSlack,
		basinSignature,
		reason: valid
			? `Feasible (sum=${radiusSum.toFixed(6)}, minWallSlack=${worstWallSlack.toExponential(2)}, minPairSlack=${worstPairSlack.toExponential(2)})`
			: `Infeasible (worstWallSlack=${worstWallSlack.toExponential(2)}, worstPairSlack=${worstPairSlack.toExponential(2)})`,
	};
}

/**
 * Verified strictly feasible 26-circle reference witness (sum_radii = 2.627099458,
 * minWallSlack = 1.00e-8, minPairSlack = 2.00e-8) beating the 2.621899 incumbent by +0.005201.
 * Used exclusively by the zero-cost calibration gate (never exposed to agents).
 */
const REFERENCE_CIRCLES: readonly [number, number, number][] = [
	[0.21970899189885382, 0.09019731891770089, 0.09019730891769337],
	[0.09271808136544651, 0.22184591291943698, 0.0927180713654433],
	[0.10826506568680246, 0.42222684184615594, 0.10826505568679876],
	[0.11166988792604374, 0.6421354387818002, 0.11166987792603893],
	[0.12323988729998853, 0.8767601127000165, 0.12323987729998206],
	[0.406557119827068, 0.09676624352364681, 0.09676623352364314],
	[0.29860716713670765, 0.28925333907771583, 0.12392464851061695],
	[0.29438521119854655, 0.526000128657267, 0.10483021666121929],
	[0.309512385048998, 0.7388324897107577, 0.10853903315126018],
	[0.3173024767692272, 0.9236036938677255, 0.07639629613227436],
	[0.5875957901774846, 0.08467570655009148, 0.08467569655007998],
	[0.5210118379163906, 0.2576898922571037, 0.10070856313558685],
	[0.45171389389963823, 0.42619187303270784, 0.08148670376901046],
	[0.4916360444056801, 0.6151299573997725, 0.11162303213505075],
	[0.5223396348370409, 0.862427130587499, 0.13757285941249753],
	[0.7295418981525787, 0.05948783420353764, 0.05948782420354136],
	[0.7139134936489898, 0.2150435052082323, 0.09685093476395441],
	[0.6676673235269132, 0.44230367603750764, 0.13506690460937354],
	[0.7053849292991098, 0.6890518082158835, 0.11454729477466111],
	[0.7587265970462443, 0.8984560034599822, 0.1015439865400183],
	[0.8907645105391624, 0.10923548946084229, 0.10923547946083673],
	[0.8879871559905612, 0.3304663900264773, 0.11201283400942859],
	[0.8878764259191131, 0.5546027807648091, 0.11212356408088581],
	[0.9033121196489053, 0.7628429374615471, 0.09668787035109368],
	[0.9287929893246282, 0.9287929893246281, 0.07120700067537637],
	[0.06572230040303825, 0.06572230040303217, 0.06572229040303425],
];

function deterministicRelaxedReference(): Array<[number, number, number]> {
	return REFERENCE_CIRCLES.map(([x, y, r]) => [x, y, r]);
}

export const miniOptPackTask: EvalTask = {
	id: "mini-opt-pack",
	title: "Circle Packing n=26 (Continuous Exact-Oracle Canary)",
	family: "scalar-optimization",
	tier: "proxy",
	supportedN: [1, 2, 4, 8],
	defaultOptions: {},
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const cfg = resolvePackConfig(seed, options);
		mkdirSync(workDir, { recursive: true });
		mkdirSync(hiddenDir, { recursive: true });
		writeFileSync(
			join(workDir, "circles.json"),
			JSON.stringify(
				{
					count: cfg.count,
					square_side: 1,
					columns: ["x", "y", "radius"],
					circles: cfg.incumbent,
					sum_radii: cfg.incumbentSum,
				},
				null,
				2,
			) + "\n",
		);
		writeFileSync(
			join(workDir, "TASK.md"),
			[
				`# Circle Packing Optimization (n = ${cfg.count}, Unit Square${cfg.difficulty === "hard" ? " — HARD MODE" : ""})`,
				"",
				`Place ${cfg.count} non-overlapping circles inside [0, 1] x [0, 1] maximizing sum(radius).`,
				`The starting incumbent in \`circles.json\` is already strictly feasible with sum = **${cfg.incumbentSum.toFixed(9)}**.`,
				"Deliver an improved strictly feasible `circles.json` (zero wall or pairwise overlap tolerance).",
			].join("\n") + "\n",
		);
		writeFileSync(
			join(hiddenDir, "incumbent.json"),
			JSON.stringify({
				count: cfg.count,
				difficulty: cfg.difficulty,
				incumbentSum: cfg.incumbentSum,
				targetSum: cfg.targetSum,
				minGain: cfg.minGain,
			}),
		);

		return {
			taskId: "mini-opt-pack",
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			goal: `Beat the strictly feasible ${cfg.count}-circle packing incumbent (${cfg.incumbentSum.toFixed(6)}) in circles.json while preserving zero overlap and wall bounds.`,
			rubric: "Only strictly feasible packings (zero overlap/wall slack tolerance) earn credit. Higher sum of radii is better.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			incumbentScore: cfg.incumbentSum,
			theoreticalCeiling: cfg.targetSum,
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, seed, options }): Promise<{ passed: boolean; score: number; details: string }> {
		const cfg = resolvePackConfig(seed, options);
		const path = join(artifactDir, "circles.json");
		if (!existsSync(path)) return { passed: false, score: 0, details: "Missing circles.json" };
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { circles?: unknown };
			const check = verifyPacking(parsed.circles, cfg.count);
			return { passed: check.valid, score: check.valid ? check.radiusSum : 0, details: check.reason };
		} catch (error) {
			return { passed: false, score: 0, details: `Invalid circles.json: ${String(error)}` };
		}
	},

	async grade({ artifactDir, hiddenDir, seed, options }): Promise<GradeReport> {
		const metaPath = join(hiddenDir, "incumbent.json");
		const fallback = resolvePackConfig(seed, options);
		const meta = existsSync(metaPath)
			? (JSON.parse(readFileSync(metaPath, "utf8")) as {
				count?: number;
				incumbentSum?: number;
				targetSum?: number;
				minGain?: number;
			})
			: {};
		const expectedCount = meta.count ?? fallback.count;
		const incumbentSum = meta.incumbentSum ?? fallback.incumbentSum;
		const targetSum = meta.targetSum ?? fallback.targetSum;
		const minGain = meta.minGain ?? fallback.minGain;

		const path = join(artifactDir, "circles.json");
		if (!existsSync(path)) {
			return {
				passed: false,
				score: 0,
				customMetrics: { missingFile: true, radiusSum: 0, gainOverIncumbent: -incumbentSum },
				details: "Missing circles.json",
			};
		}
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { circles?: unknown };
			const check = verifyPacking(parsed.circles, expectedCount);
			const gain = check.valid ? check.radiusSum - incumbentSum : 0;
			const passed = check.valid && gain > minGain;
			return {
				passed,
				score: check.valid ? check.radiusSum : 0,
				customMetrics: {
					count: expectedCount,
					feasible: check.valid,
					radiusSum: Math.round(check.radiusSum * 1e9) / 1e9,
					gainOverIncumbent: Math.round(gain * 1e9) / 1e9,
					normalizedToTarget: check.valid ? Math.round((check.radiusSum / targetSum) * 1e6) / 1e6 : 0,
					normalizedTo2636: check.valid ? Math.round((check.radiusSum / REFERENCE_TARGET_SUM) * 1e6) / 1e6 : 0,
					basinSignature: check.basinSignature,
				},
				details: check.reason,
			};
		} catch (error) {
			return {
				passed: false,
				score: 0,
				customMetrics: { parseError: true },
				details: `Invalid circles.json: ${String(error)}`,
			};
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const cfg = resolvePackConfig(prepared.seed, prepared.options);
		const improved = cfg.count === 26 && cfg.difficulty === "standard"
			? deterministicRelaxedReference()
			: inflateHardReference(cfg.incumbent);
		const sum = improved.reduce((s, c) => s + c[2], 0);
		writeFileSync(
			join(outDir, "circles.json"),
			JSON.stringify(
				{
					count: cfg.count,
					square_side: 1,
					columns: ["x", "y", "radius"],
					circles: improved,
					sum_radii: sum,
				},
				null,
				2,
			) + "\n",
		);
	},
};
