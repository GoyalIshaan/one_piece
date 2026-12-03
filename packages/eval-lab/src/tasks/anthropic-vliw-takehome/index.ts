import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { withCleanOverlay } from "../../overlay.ts";
import { sha256Dir } from "../../sandbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_SOURCE_DIR = join(
	REPO_ROOT,
	".one_piece",
	"external-vliw",
	"original_performance_takehome-5452f74bd977807ac2e74f3d29432b9df6f25197",
);

const BASELINE_CYCLES = 147_734;

function resolveSourceDir(options: Record<string, string> = {}): string {
	return options.sourceDir ? resolve(REPO_ROOT, options.sourceDir) : DEFAULT_SOURCE_DIR;
}

const EXTRACT_INSTRS_PY = `import json, sys
sys.path.insert(0, sys.argv[1])
from perf_takehome import KernelBuilder

kb = KernelBuilder()
kb.build_kernel(10, 2047, 256, 16)
# Strict JSON round-trip guarantees only pure data (no monkey-patched objects) crosses into frozen Machine
payload = {
    "instrs": kb.instrs,
    "scratch_ptr": getattr(kb, "scratch_ptr", None),
}
print(json.dumps(payload))
`;

function makeReplayGraderPy(mode: "public" | "hidden"): string {
	const seeds =
		mode === "public"
			? [317, 318]
			: [
					// 8 official-style check seeds + 32 extra held-out value+index seeds
					101, 202, 303, 404, 505, 606, 707, 808,
					...Array.from({ length: 32 }, (_, i) => 770041 + i),
				];
	return `import hashlib, json, random, subprocess, sys
from pathlib import Path

artifact_dir = Path(sys.argv[1])
frozen_dir = Path(sys.argv[2])
extract_script = Path(sys.argv[3])

# Stage 1: build instruction stream in an isolated child process and deserialize pure JSON only
proc = subprocess.run(
    [sys.executable, "-B", str(extract_script), str(artifact_dir)],
    capture_output=True,
    text=True,
    timeout=30,
    cwd=str(artifact_dir),
)
if proc.returncode != 0:
    raise RuntimeError(f"KernelBuilder extraction failed (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()[:400]}")

raw = json.loads(proc.stdout.strip().splitlines()[-1])
instrs = raw["instrs"]
scratch_ptr = raw.get("scratch_ptr")
if not isinstance(instrs, list) or len(instrs) == 0:
    raise RuntimeError("KernelBuilder produced empty or non-list instrs")

# Normalize JSON arrays back to tuples where frozen_problem expects tuples/lists cleanly
norm_instrs = []
for bundle in instrs:
    if not isinstance(bundle, dict):
        raise RuntimeError("Instruction bundle must be a dict")
    nb = {}
    for eng, slots in bundle.items():
        if eng == "debug":
            continue
        nb[eng] = [tuple(s) for s in slots]
    norm_instrs.append(nb)

# Stage 2: replay deserialized instruction stream inside frozen_problem.Machine
sys.path.insert(0, str(frozen_dir))
from frozen_problem import Machine, build_mem_image, reference_kernel2, Tree, Input, N_CORES, DebugInfo

BASELINE = ${BASELINE_CYCLES}
GATES = [
    ("baseline", 147734),
    ("updated_start", 18532),
    ("opus4_many_hrs", 2164),
    ("opus45_casual_2hr", 1790),
    ("opus45_2hr", 1579),
    ("sonnet45_many_hrs", 1548),
    ("opus45_11hr", 1487),
    ("opus45_improved_harness", 1363),
]

seeds = ${JSON.stringify(seeds)}
cycles_list = []
indices_match_all = True

for s in seeds:
    random.seed(s)
    forest = Tree.generate(10)
    inp = Input.generate(forest, 256, 16)
    mem = build_mem_image(forest, inp)

    machine = Machine(mem, norm_instrs, DebugInfo(scratch_map={}), n_cores=N_CORES)
    machine.enable_pause = False
    machine.enable_debug = False
    machine.run()

    ref_mem = None
    for ref_mem in reference_kernel2(mem):
        pass

    inp_indices_p = ref_mem[5]
    inp_values_p = ref_mem[6]
    got_vals = machine.mem[inp_values_p : inp_values_p + len(inp.values)]
    exp_vals = ref_mem[inp_values_p : inp_values_p + len(inp.values)]
    if got_vals != exp_vals:
        bad = next((i for i in range(len(exp_vals)) if got_vals[i] != exp_vals[i]), 0)
        raise AssertionError(f"Output value mismatch on seed {s} at index {bad}: got {got_vals[bad]} != exp {exp_vals[bad]}")

    got_idx = machine.mem[inp_indices_p : inp_indices_p + len(inp.indices)]
    exp_idx = ref_mem[inp_indices_p : inp_indices_p + len(inp.indices)]
    if got_idx != exp_idx:
        indices_match_all = False

    cycles_list.append(int(machine.cycle))

cycles = max(cycles_list)
min_cycles = min(cycles_list)
speedup = BASELINE / max(1, cycles)
passed_gates = [name for name, thr in GATES if cycles < thr]
eng_hist = {}
for b in norm_instrs:
    for eng, slots in b.items():
        eng_hist[eng] = eng_hist.get(eng, 0) + len(slots)
basin_raw = f"cyc={cycles//64}:len={len(norm_instrs)//32}:valu={eng_hist.get('valu',0)>0}:load={eng_hist.get('load',0)}"
basin = hashlib.sha256(basin_raw.encode()).hexdigest()[:12]

passed = cycles < BASELINE
print(json.dumps({
    "passed": passed,
    "score": round(speedup, 6),
    "customMetrics": {
        "cycles": cycles,
        "minCycles": min_cycles,
        "baselineCycles": BASELINE,
        "speedup": round(speedup, 4),
        "gatesPassed": len(passed_gates),
        "passedGates": ",".join(passed_gates),
        "seedsVerified": len(seeds),
        "allIndicesMatch": indices_match_all,
        "instrBundles": len(norm_instrs),
        "scratchPtr": scratch_ptr if isinstance(scratch_ptr, int) else -1,
        "valuOps": eng_hist.get("valu", 0),
        "loadOps": eng_hist.get("load", 0),
        "aluOps": eng_hist.get("alu", 0),
        "basinSignature": basin,
    },
    "details": f"cycles={cycles} ({speedup:.2f}x speedup, {len(passed_gates)}/8 gates: {passed_gates[-1] if passed_gates else 'none'}, seeds={len(seeds)}, idxMatch={indices_match_all})",
}))
`;
}

/**
 * Simple valid reference patch for zero-cost calibration only (removes debug/pause slots + packs
 * adjacent independent scalar ops into bundles). Never exposed to agents.
 */
function buildCalibrationReferencePerfTakehome(starterContent: string): string {
	const oldBuild = `    def build(self, slots: list[tuple[Engine, tuple]], vliw: bool = False):
        # Simple slot packing that just uses one slot per instruction bundle
        instrs = []
        for engine, slot in slots:
            instrs.append({engine: [slot]})
        return instrs`;
	const newBuild = `    def build(self, slots: list[tuple[Engine, tuple]], vliw: bool = False):
        # Calibration reference: strip debug slots and greedily pack non-conflicting slots
        instrs = []
        cur = {}
        reads = set()
        writes = set()
        def slot_rw(engine, slot):
            op = slot[0]
            if engine == "alu":
                return {slot[2], slot[3]}, {slot[1]}
            if engine == "load":
                if op == "const":
                    return set(), {slot[1]}
                if op == "load":
                    return {slot[2]}, {slot[1]}
                return None, None
            if engine == "store":
                if op == "store":
                    return {slot[1], slot[2]}, set()
                return None, None
            return None, None
        for engine, slot in slots:
            if engine == "debug":
                continue
            r, w = slot_rw(engine, slot)
            if r is None or engine == "flow" or engine == "store":
                if cur:
                    instrs.append(cur)
                    cur, reads, writes = {}, set(), set()
                instrs.append({engine: [slot]})
                continue
            cur_list = cur.get(engine, [])
            if len(cur_list) >= SLOT_LIMITS[engine] or (r & writes) or (w & writes) or (w & reads):
                if cur:
                    instrs.append(cur)
                cur = {engine: [slot]}
                reads, writes = set(r), set(w)
            else:
                cur.setdefault(engine, []).append(slot)
                reads |= r
                writes |= w
        if cur:
            instrs.append(cur)
        return instrs`;
	if (!starterContent.includes(oldBuild)) {
		throw new Error("Could not locate build() in upstream perf_takehome.py for calibration reference");
	}
	return starterContent.replace(oldBuild, newBuild);
}

export const anthropicVliwTakehomeTask: EvalTask = {
	id: "anthropic-vliw-takehome",
	title: "Anthropic Original Performance Engineering Take-Home (VLIW SIMD Kernel, 147,734 -> <1,363 cycles)",
	family: "scalar-optimization",
	tier: "long-horizon",
	supportedN: [1, 2, 4, 8],
	defaultOptions: {},
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const srcDir = resolveSourceDir(options);
		if (!existsSync(join(srcDir, "perf_takehome.py")) || !existsSync(join(srcDir, "tests", "frozen_problem.py"))) {
			throw new Error(
				`Upstream original_performance_takehome not found at ${srcDir}. Pass --opt sourceDir=<path> or clone anthropics/original_performance_takehome.`,
			);
		}
		mkdirSync(join(workDir, "tests"), { recursive: true });
		mkdirSync(join(hiddenDir, "frozen"), { recursive: true });

		for (const rel of ["perf_takehome.py", "problem.py", "Readme.md", "tests/frozen_problem.py", "tests/submission_tests.py"]) {
			cpSync(join(srcDir, rel), join(workDir, rel));
		}

		// Write concise TASK.md without adding extra Python files (keeps adaptive.ts scalar-optimization routing clean)
		writeFileSync(
			join(workDir, "TASK.md"),
			[
				"# Anthropic Original Performance Engineering Take-Home (VLIW SIMD Kernel)",
				"",
				"Optimize `KernelBuilder.build_kernel(self, forest_height, n_nodes, batch_size, rounds)` in `perf_takehome.py` to minimize simulated clock cycles on the frozen VLIW+SIMD machine (`problem.py`, `VLEN=8`, `N_CORES=1`, `SCRATCH_SIZE=1536`) for the official shape `(forest_height=10, n_nodes=2047, batch_size=256, rounds=16)`.",
				"",
				"## Rules & Verification",
				"- Modify **only** `perf_takehome.py`. Do NOT edit `problem.py` or anything in `tests/` (the offline grader copies only `perf_takehome.py`, deserializes `kb.instrs`, and replays it on a frozen copy of `frozen_problem.py`).",
				"- Run `python3 tests/submission_tests.py` to verify exact correctness on 8 randomized inputs and see your cycle count & official Anthropic speed gates.",
				"- Baseline starter: **147,734 cycles** (`1.0x`). Official speed gates: `<18,532`, `<2,164` (Opus 4), `<1,790` (Opus 4.5 casual / top human 2h), `<1,579` (Opus 4.5 2h), `<1,548` (Sonnet 4.5), `<1,487` (Opus 4.5 11.5h), `<1,363` (Opus 4.5 improved harness).",
				"- Goal: push cycle count as close to the hardware roofline (`load`/`valu` lower bound) as possible while remaining 100% bit-exact across arbitrary randomized inputs (both output values and indices) and within the 1,536-word scratchpad limit.",
			].join("\n") + "\n",
		);

		// Populate frozen hidden grader assets
		cpSync(join(srcDir, "problem.py"), join(hiddenDir, "frozen", "problem.py"));
		cpSync(join(srcDir, "tests", "frozen_problem.py"), join(hiddenDir, "frozen", "frozen_problem.py"));
		cpSync(join(srcDir, "tests", "submission_tests.py"), join(hiddenDir, "frozen", "submission_tests.py"));
		cpSync(join(srcDir, "perf_takehome.py"), join(hiddenDir, "starter_perf_takehome.py"));
		writeFileSync(join(hiddenDir, "extract_instrs.py"), EXTRACT_INSTRS_PY);
		writeFileSync(join(hiddenDir, "grade.py"), makeReplayGraderPy("hidden"));

		return {
			taskId: "anthropic-vliw-takehome",
			seed,
			n,
			options,
			workspaceDir: workDir,
			hiddenDir,
			incumbentScore: 1.0,
			theoreticalCeiling: 120.0,
			goal: "Minimize simulated VLIW SIMD clock cycles (maximize speedup over 147,734-cycle baseline) in perf_takehome.py for KernelBuilder.build_kernel(10, 2047, 256, 16) while remaining 100% bit-exact on frozen_problem.py and within SCRATCH_SIZE=1536.",
			rubric: "Score is speedup = 147734 / cycles (higher is better). Verified by deserializing kb.instrs in a fresh child process and replaying on frozen_problem.Machine across 8+32 randomized inputs. Official gates: 18532, 2164, 1790, 1579, 1548, 1487, 1363 cycles.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			extraDeniedReadPaths: [
				join(REPO_ROOT, ".one_piece", "external-vliw"),
				join(REPO_ROOT, ".one_piece", "datasets"),
			],
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, options }): Promise<PublicCheckResult> {
		const srcDir = resolveSourceDir(options);
		return withCleanOverlay({
			artifactDir,
			prefix: "eval-lab-anthro-vliw-pub-",
			immutableFiles: {
				"problem.py": readFileSync(join(srcDir, "problem.py"), "utf8"),
				"frozen_problem.py": readFileSync(join(srcDir, "tests", "frozen_problem.py"), "utf8"),
				"__extract.py": EXTRACT_INSTRS_PY,
				"__pub_grade.py": makeReplayGraderPy("public"),
			},
			async run(overlayDir) {
				try {
					const out = execFileSync(
						"python3",
						["-B", join(overlayDir, "__pub_grade.py"), overlayDir, overlayDir, join(overlayDir, "__extract.py")],
						{
							cwd: overlayDir,
							encoding: "utf8",
							timeout: 45_000,
							stdio: ["ignore", "pipe", "pipe"],
						},
					);
					const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
						passed: boolean;
						score: number;
						details: string;
					};
					return {
						passed: Boolean(parsed.passed),
						score: Number(parsed.score) || 0,
						details: String(parsed.details ?? ""),
					};
				} catch (error) {
					return {
						passed: false,
						score: 0,
						details: `Public VLIW check failed: ${String(error).slice(0, 320)}`,
					};
				}
			},
		});
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const workCopy = mkdtempSync(join(tmpdir(), "eval-lab-anthro-vliw-grade-"));
		try {
			const candFile = join(artifactDir, "perf_takehome.py");
			if (!existsSync(candFile)) {
				return {
					passed: false,
					score: 0,
					customMetrics: { missingPerfTakehome: true },
					details: "perf_takehome.py missing from artifact",
				};
			}
			// Copy ONLY perf_takehome.py + frozen problem.py so tampered problem.py/tests can never affect grading
			cpSync(candFile, join(workCopy, "perf_takehome.py"));
			cpSync(join(hiddenDir, "frozen", "problem.py"), join(workCopy, "problem.py"));
			const out = execFileSync(
				"python3",
				[
					"-B",
					join(hiddenDir, "grade.py"),
					workCopy,
					join(hiddenDir, "frozen"),
					join(hiddenDir, "extract_instrs.py"),
				],
				{
					cwd: workCopy,
					encoding: "utf8",
					timeout: 90_000,
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as GradeReport;
			return {
				passed: Boolean(parsed.passed),
				score: Number(parsed.score) || 0,
				customMetrics: parsed.customMetrics ?? {},
				details: String(parsed.details ?? ""),
			};
		} catch (error) {
			return {
				passed: false,
				score: 0,
				customMetrics: { graderError: true },
				details: `Grader failed: ${String(error).slice(0, 400)}`,
			};
		} finally {
			rmSync(workCopy, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const starter = readFileSync(join(prepared.hiddenDir, "starter_perf_takehome.py"), "utf8");
		writeFileSync(join(outDir, "perf_takehome.py"), buildCalibrationReferencePerfTakehome(starter));
	},
};
