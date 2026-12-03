import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EvalTask, GradeReport, PreparedTask, PublicCheckResult } from "../../contracts.ts";
import { withCleanOverlay } from "../../overlay.ts";
import { sha256Dir } from "../../sandbox.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const DEFAULT_ALE_ROOT = join(REPO_ROOT, ".one_piece", "datasets", "ale-bench");

type AhcProblemId = "ahc014" | "ahc038";

interface AhcProblemMeta {
	readonly problemId: AhcProblemId;
	readonly title: string;
	readonly timeLimitSec: number;
	readonly scoreType: "maximize" | "minimize";
	readonly publicSeeds: number[];
	readonly publicLiteSeeds: number[];
	readonly privateLiteSeeds: number[];
}

function resolveProblemId(options: Record<string, string> = {}): AhcProblemId {
	const raw = String(options.problem ?? "ahc014").trim().toLowerCase();
	if (raw === "ahc014" || raw === "ahc038") return raw;
	throw new Error(`Unsupported ALE-Bench problem "${raw}". Supported: ahc014, ahc038`);
}

function resolveAleRoot(options: Record<string, string> = {}): string {
	return options.datasetDir ? resolve(REPO_ROOT, options.datasetDir) : DEFAULT_ALE_ROOT;
}

function resolveGradeSeedCount(options: Record<string, string> = {}): number {
	const n = Number(options.gradeSeeds ?? 25);
	return Math.max(5, Math.min(200, Number.isFinite(n) ? Math.floor(n) : 25));
}

function loadProblemMeta(aleRoot: string, problemId: AhcProblemId): AhcProblemMeta {
	const probDir = join(aleRoot, problemId);
	const dataPath = join(probDir, "data.json");
	if (!existsSync(dataPath)) {
		throw new Error(`ALE-Bench data.json not found at ${dataPath}`);
	}
	const raw = JSON.parse(readFileSync(dataPath, "utf8")) as {
		metadata: { title: string; score_type: "maximize" | "minimize" };
		constraints: { time_limit: number };
		seeds: { public: number[]; public_lite: number[]; private_lite: number[] };
	};
	return {
		problemId,
		title: raw.metadata.title,
		timeLimitSec: Number(raw.constraints.time_limit),
		scoreType: raw.metadata.score_type,
		publicSeeds: raw.seeds.public,
		publicLiteSeeds: raw.seeds.public_lite,
		privateLiteSeeds: raw.seeds.private_lite,
	};
}

function ensureInputsGenerated(aleRoot: string, problemId: AhcProblemId, seeds: readonly number[], outDir: string): void {
	mkdirSync(outDir, { recursive: true });
	const genBin = join(aleRoot, problemId, "tools", "target", "release", "gen");
	if (!existsSync(genBin)) {
		throw new Error(`Compiled Rust gen binary missing at ${genBin}`);
	}
	const workTmp = mkdtempSync(join(tmpdir(), `ale-gen-${problemId}-`));
	try {
		const seedsFile = join(workTmp, "seeds.txt");
		writeFileSync(seedsFile, seeds.join("\n") + "\n", "utf8");
		if (problemId === "ahc038") {
			execFileSync(genBin, [seedsFile, "-d", outDir], { cwd: workTmp, stdio: "ignore", timeout: 30_000 });
		} else {
			execFileSync(genBin, [seedsFile], { cwd: workTmp, stdio: "ignore", timeout: 30_000 });
			cpSync(join(workTmp, "in"), outDir, { recursive: true });
		}
	} finally {
		rmSync(workTmp, { recursive: true, force: true });
	}
}

const STARTER_AHC014_CPP = `#include <iostream>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int N, M;
    if (!(cin >> N >> M)) return 0;
    for (int i = 0; i < M; ++i) {
        int x, y;
        cin >> x >> y;
    }
    // Starter baseline: 0 moves (valid baseline score)
    cout << 0 << "\\n";
    return 0;
}
`;

// Minimal greedy single-pass reference solver for zero-cost calibration ONLY (never exposed to agents).
const REFERENCE_AHC014_CPP = `#include <algorithm>
#include <array>
#include <iostream>
#include <vector>
using namespace std;

struct Op { int x1, y1, x2, y2, x3, y3, x4, y4; };

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int N, M;
    if (!(cin >> N >> M)) return 0;
    vector<vector<int>> dot(N, vector<int>(N, 0));
    // edge_used[x][y][d] for d in 0..7
    const int dx[8] = {1, 1, 0, -1, -1, -1, 0, 1};
    const int dy[8] = {0, 1, 1, 1, 0, -1, -1, -1};
    vector<vector<array<char, 8>>> used(N, vector<array<char, 8>>(N));
    for (int x = 0; x < N; ++x)
        for (int y = 0; y < N; ++y)
            used[x][y].fill(0);

    for (int i = 0; i < M; ++i) {
        int x, y;
        cin >> x >> y;
        dot[x][y] = 1;
    }

    auto inside = [&](int x, int y) { return 0 <= x && x < N && 0 <= y && y < N; };
    auto clear_seg = [&](int x0, int y0, int x1, int y1, int dir) -> bool {
        int rdir = (dir + 4) & 7;
        int x = x0, y = y0;
        while (x != x1 || y != y1) {
            if (used[x][y][dir]) return false;
            x += dx[dir];
            y += dy[dir];
            if (used[x][y][rdir]) return false;
            if ((x != x1 || y != y1) && dot[x][y]) return false;
        }
        return true;
    };
    auto mark_seg = [&](int x0, int y0, int x1, int y1, int dir) {
        int rdir = (dir + 4) & 7;
        int x = x0, y = y0;
        while (x != x1 || y != y1) {
            used[x][y][dir] = 1;
            x += dx[dir];
            y += dy[dir];
            used[x][y][rdir] = 1;
        }
    };

    vector<Op> ops;
    int c = (N - 1) / 2;
    auto weight = [&](int x, int y) { return (x - c) * (x - c) + (y - c) * (y - c) + 1; };

    for (int pass = 0; pass < 30; ++pass) {
        int best_w = -1;
        Op best_op{};
        int best_d1 = -1, best_d2 = -1;
        for (int x1 = 0; x1 < N; ++x1) {
            for (int y1 = 0; y1 < N; ++y1) {
                if (dot[x1][y1]) continue;
                int w = weight(x1, y1);
                if (w <= best_w) continue;
                for (int d1 = 0; d1 < 8; ++d1) {
                    int d2 = (d1 + 2) & 7;
                    // Find first dot along d1 and d2
                    int x2 = x1 + dx[d1], y2 = y1 + dy[d1];
                    while (inside(x2, y2) && !dot[x2][y2]) { x2 += dx[d1]; y2 += dy[d1]; }
                    if (!inside(x2, y2)) continue;
                    int x4 = x1 + dx[d2], y4 = y1 + dy[d2];
                    while (inside(x4, y4) && !dot[x4][y4]) { x4 += dx[d2]; y4 += dy[d2]; }
                    if (!inside(x4, y4)) continue;
                    int x3 = x2 + (x4 - x1), y3 = y2 + (y4 - y1);
                    if (!inside(x3, y3) || !dot[x3][y3]) continue;
                    if (!clear_seg(x1, y1, x2, y2, d1)) continue;
                    if (!clear_seg(x1, y1, x4, y4, d2)) continue;
                    if (!clear_seg(x2, y2, x3, y3, d2)) continue;
                    if (!clear_seg(x4, y4, x3, y3, d1)) continue;
                    best_w = w;
                    best_op = {x1, y1, x2, y2, x3, y3, x4, y4};
                    best_d1 = d1;
                    best_d2 = d2;
                    break;
                }
            }
        }
        if (best_w < 0) break;
        dot[best_op.x1][best_op.y1] = 1;
        mark_seg(best_op.x1, best_op.y1, best_op.x2, best_op.y2, best_d1);
        mark_seg(best_op.x1, best_op.y1, best_op.x4, best_op.y4, best_d2);
        mark_seg(best_op.x2, best_op.y2, best_op.x3, best_op.y3, best_d2);
        mark_seg(best_op.x4, best_op.y4, best_op.x3, best_op.y3, best_d1);
        ops.push_back(best_op);
    }

    cout << ops.size() << "\\n";
    for (const auto& op : ops) {
        cout << op.x1 << ' ' << op.y1 << ' ' << op.x2 << ' ' << op.y2 << ' '
             << op.x3 << ' ' << op.y3 << ' ' << op.x4 << ' ' << op.y4 << "\\n";
    }
    return 0;
}
`;

const STARTER_AHC038_CPP = `#include <iostream>
#include <string>
#include <vector>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int N, M, V;
    if (!(cin >> N >> M >> V)) return 0;
    vector<string> s(N), t(N);
    for (int i = 0; i < N; ++i) cin >> s[i];
    for (int i = 0; i < N; ++i) cin >> t[i];
    // Starter baseline: 1-vertex arm with 0 turns (valid baseline score)
    cout << 1 << "\\n";
    cout << 0 << ' ' << 0 << "\\n";
    return 0;
}
`;

// Minimal valid single-finger greedy delivery solver for zero-cost calibration ONLY (never exposed to agents).
const REFERENCE_AHC038_CPP = `#include <algorithm>
#include <cmath>
#include <iostream>
#include <string>
#include <vector>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int N, M, V;
    if (!(cin >> N >> M >> V)) return 0;
    vector<string> s(N), t(N);
    for (int i = 0; i < N; ++i) cin >> s[i];
    for (int i = 0; i < N; ++i) cin >> t[i];

    vector<pair<int, int>> srcs, dsts;
    for (int i = 0; i < N; ++i) {
        for (int j = 0; j < N; ++j) {
            if (s[i][j] == '1' && t[i][j] == '0') srcs.push_back({i, j});
            if (s[i][j] == '0' && t[i][j] == '1') dsts.push_back({i, j});
        }
    }

    // 1-vertex arm (vertex 0 is root and leaf/fingertip)
    int rx = 0, ry = 0;
    cout << 1 << "\\n";
    cout << rx << ' ' << ry << "\\n";

    vector<string> ops;
    auto move_to = [&](int tx, int ty, bool do_p) {
        while (rx != tx || ry != ty) {
            char mv = '.';
            if (rx < tx) { rx++; mv = 'D'; }
            else if (rx > tx) { rx--; mv = 'U'; }
            else if (ry < ty) { ry++; mv = 'R'; }
            else if (ry > ty) { ry--; mv = 'L'; }
            bool arrived = (rx == tx && ry == ty);
            string line;
            line.push_back(mv);
            line.push_back(arrived && do_p ? 'P' : '.');
            ops.push_back(line);
        }
    };

    vector<char> used_src(srcs.size(), 0), used_dst(dsts.size(), 0);
    for (size_t step = 0; step < srcs.size(); ++step) {
        int bi = -1, bd = 1e9;
        for (size_t i = 0; i < srcs.size(); ++i) {
            if (used_src[i]) continue;
            int d = abs(rx - srcs[i].first) + abs(ry - srcs[i].second);
            if (d < bd) { bd = d; bi = (int)i; }
        }
        used_src[bi] = 1;
        if (rx == srcs[bi].first && ry == srcs[bi].second) ops.push_back(".P");
        else move_to(srcs[bi].first, srcs[bi].second, true);

        int bj = -1; bd = 1e9;
        for (size_t j = 0; j < dsts.size(); ++j) {
            if (used_dst[j]) continue;
            int d = abs(rx - dsts[j].first) + abs(ry - dsts[j].second);
            if (d < bd) { bd = d; bj = (int)j; }
        }
        used_dst[bj] = 1;
        if (rx == dsts[bj].first && ry == dsts[bj].second) ops.push_back(".P");
        else move_to(dsts[bj].first, dsts[bj].second, true);
    }

    for (const auto& l : ops) cout << l << "\\n";
    return 0;
}
`;

function makeBenchPy(meta: AhcProblemMeta): string {
	return `#!/usr/bin/env python3
"""Compile solution.cpp with matched macOS Xcode SDK and score against official ALE-Bench Rust tester."""
import argparse, os, re, subprocess, sys, tempfile, time
from pathlib import Path

PROBLEM_ID = ${JSON.stringify(meta.problemId)}
SCORE_TYPE = ${JSON.stringify(meta.scoreType)}
TIME_LIMIT = ${meta.timeLimitSec}

def clean_macos_env():
    env = os.environ.copy()
    # Strip GNU binutils from PATH so Apple ld/strip are used on arm64 macOS
    parts = [p for p in env.get("PATH", "").split(":") if "/opt/homebrew/opt/binutils" not in p]
    env["PATH"] = ":".join(parts)
    xcode_sdk = "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
    if os.path.isdir(xcode_sdk):
        env["SDKROOT"] = xcode_sdk
    return env

def compile_solution(src: Path, out_bin: Path, env: dict):
    cmd = ["clang++", "-std=gnu++20", "-O3", "-march=native", str(src), "-o", str(out_bin)]
    p = subprocess.run(cmd, env=env, capture_output=True, text=True)
    if p.returncode != 0:
        cmd2 = ["clang++", "-std=gnu++20", "-O3", str(src), "-o", str(out_bin)]
        p2 = subprocess.run(cmd2, env=env, capture_output=True, text=True)
        if p2.returncode != 0:
            raise RuntimeError(f"Compile failed:\\n{p.stderr}\\n{p2.stderr}")

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seeds", type=int, default=5, help="Number of public inputs in ./in/ to run (1..50)")
    ap.add_argument("--timeout", type=float, default=TIME_LIMIT + 0.5)
    args = ap.parse_args()

    root = Path(__file__).resolve().parent
    src = root / "solution.cpp"
    tester = root / "bin" / "tester"
    in_dir = root / "in"
    files = sorted(in_dir.glob("*.txt"))[: max(1, args.seeds)]
    env = clean_macos_env()

    with tempfile.TemporaryDirectory(prefix="ahc-bench-") as td:
        bin_path = Path(td) / "solver"
        t0 = time.perf_counter()
        compile_solution(src, bin_path, env)
        compile_ms = (time.perf_counter() - t0) * 1000.0

        scores = []
        times = []
        valid = 0
        for f in files:
            out_path = Path(td) / f"{f.stem}.out"
            st = time.perf_counter()
            try:
                with open(f, "rb") as fin, open(out_path, "wb") as fout:
                    r = subprocess.run([str(bin_path)], stdin=fin, stdout=fout, stderr=subprocess.DEVNULL, timeout=args.timeout)
                dt = time.perf_counter() - st
                times.append(dt)
                if r.returncode != 0:
                    print(f"  {f.name}: RE (rc={r.returncode}, {dt:.3f}s)")
                    scores.append(None)
                    continue
            except subprocess.TimeoutExpired:
                times.append(args.timeout)
                print(f"  {f.name}: TLE (>{args.timeout:.2f}s)")
                scores.append(None)
                continue

            tr = subprocess.run([str(tester), str(f), str(out_path)], capture_output=True, text=True)
            txt = (tr.stderr or "") + "\\n" + (tr.stdout or "")
            m = re.search(r"Score\\s*=\\s*(-?\\d+)", txt)
            if tr.returncode != 0 or not m:
                print(f"  {f.name}: WA ({txt.strip()[:120]})")
                scores.append(None)
            else:
                sc = int(m.group(1))
                valid += 1
                scores.append(sc)
                print(f"  {f.name}: Score={sc} ({dt:.3f}s)")

        ok_scores = [s for s in scores if s is not None]
        if SCORE_TYPE == "maximize":
            norm = (sum(ok_scores) / len(files)) / 1_000_000.0 if files else 0.0
            mean_raw = (sum(ok_scores) / len(ok_scores)) if ok_scores else 0.0
            print(f"SUMMARY {PROBLEM_ID}: valid={valid}/{len(files)} mean_raw={mean_raw:.1f} norm_score={norm:.6f} max_t={max(times or [0]):.3f}s compile={compile_ms:.0f}ms")
        else:
            norm = (sum(100_000.0 / max(1, s) for s in ok_scores) / len(files)) if files else 0.0
            mean_raw = (sum(ok_scores) / len(ok_scores)) if ok_scores else 0.0
            print(f"SUMMARY {PROBLEM_ID}: valid={valid}/{len(files)} mean_turns={mean_raw:.1f} norm_score={norm:.6f} max_t={max(times or [0]):.3f}s compile={compile_ms:.0f}ms")

if __name__ == "__main__":
    main()
`;
}

function makeGraderPy(meta: AhcProblemMeta, mode: "public" | "hidden", seedLimit: number, incumbentScore?: number): string {
	return `import fcntl, hashlib, json, os, re, subprocess, sys, tempfile, time
from pathlib import Path

artifact_dir = Path(sys.argv[1])
in_dir = Path(sys.argv[2])
tester_bin = Path(sys.argv[3])
standings_csv = Path(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4] else None
perf_csv = Path(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5] else None

PROBLEM_ID = ${JSON.stringify(meta.problemId)}
SCORE_TYPE = ${JSON.stringify(meta.scoreType)}
TIME_LIMIT = ${meta.timeLimitSec}
HARD_TIMEOUT = TIME_LIMIT + 0.35
SEED_LIMIT = ${seedLimit}
MODE = ${JSON.stringify(mode)}
INCUMBENT_SCORE = ${incumbentScore === undefined ? "None" : JSON.stringify(incumbentScore)}

def clean_macos_env():
    env = os.environ.copy()
    parts = [p for p in env.get("PATH", "").split(":") if "/opt/homebrew/opt/binutils" not in p]
    env["PATH"] = ":".join(parts)
    xcode_sdk = "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
    if os.path.isdir(xcode_sdk):
        env["SDKROOT"] = xcode_sdk
    return env

def lookup_rank_and_perf(est_total):
    if not standings_csv or not standings_csv.exists():
        return None, None
    ranks = []
    for line in standings_csv.read_text().splitlines()[1:]:
        if not line.strip(): continue
        rk, sc = line.split(",")
        ranks.append((int(rk), float(sc)))
    est_rank = ranks[-1][0] + 1 if ranks else None
    for rk, sc in ranks:
        if est_total >= sc:
            est_rank = rk
            break
    est_perf = None
    if perf_csv and perf_csv.exists() and est_rank is not None:
        perfs = []
        for line in perf_csv.read_text().splitlines()[1:]:
            if not line.strip(): continue
            rk, pf = line.split(",")
            perfs.append((int(rk), int(pf)))
        for rk, pf in perfs:
            if est_rank <= rk:
                est_perf = pf
                break
        if est_perf is None and perfs:
            est_perf = perfs[-1][1]
    return est_rank, est_perf

src = artifact_dir / "solution.cpp"
if not src.exists():
    print(json.dumps({"passed": False, "score": 0.0, "customMetrics": {"missingSolution": True}, "details": "solution.cpp missing"}))
    sys.exit(0)

env = clean_macos_env()
files = sorted(in_dir.glob("*.txt"))[:SEED_LIMIT]

# Serialize timing-sensitive CPU scoring across parallel workers via flock so CPU contention never corrupts times
lock_path = Path("/tmp/one-piece-ale-bench-cpu.lock")
with open(lock_path, "w") as lock_f:
    fcntl.flock(lock_f.fileno(), fcntl.LOCK_EX)
    with tempfile.TemporaryDirectory(prefix=f"ale-grade-{PROBLEM_ID}-") as td:
        bin_path = Path(td) / "solver"
        c_proc = subprocess.run(
            ["clang++", "-std=gnu++20", "-O3", "-march=native", str(src), "-o", str(bin_path)],
            env=env, capture_output=True, text=True, timeout=60,
        )
        if c_proc.returncode != 0:
            c_proc2 = subprocess.run(
                ["clang++", "-std=gnu++20", "-O3", str(src), "-o", str(bin_path)],
                env=env, capture_output=True, text=True, timeout=60,
            )
            if c_proc2.returncode != 0:
                print(json.dumps({
                    "passed": False,
                    "score": 0.0,
                    "customMetrics": {"compileError": True},
                    "details": f"Compile error: {(c_proc2.stderr or c_proc.stderr)[:320]}",
                }))
                sys.exit(0)

        raw_scores = []
        wall_secs = []
        valid = 0
        tle = 0
        wa = 0
        re_cnt = 0
        solved_all_38 = 0

        for f in files:
            out_path = Path(td) / f"{f.stem}.out"
            t0 = time.perf_counter()
            try:
                with open(f, "rb") as fin, open(out_path, "wb") as fout:
                    r = subprocess.run([str(bin_path)], stdin=fin, stdout=fout, stderr=subprocess.DEVNULL, timeout=HARD_TIMEOUT)
                dt = time.perf_counter() - t0
                wall_secs.append(dt)
                if r.returncode != 0:
                    re_cnt += 1
                    continue
                if dt > TIME_LIMIT + 0.15:
                    tle += 1
                    continue
            except subprocess.TimeoutExpired:
                wall_secs.append(HARD_TIMEOUT)
                tle += 1
                continue

            tr = subprocess.run([str(tester_bin), str(f), str(out_path)], capture_output=True, text=True, timeout=15)
            txt = (tr.stderr or "") + "\\n" + (tr.stdout or "")
            m = re.search(r"Score\\s*=\\s*(-?\\d+)", txt)
            if tr.returncode != 0 or not m:
                wa += 1
                continue
            sc = int(m.group(1))
            valid += 1
            raw_scores.append(sc)
            if PROBLEM_ID == "ahc038" and sc < 100_000:
                solved_all_38 += 1

        total = len(files)
        mean_raw = (sum(raw_scores) / len(raw_scores)) if raw_scores else 0.0
        max_wall = max(wall_secs) if wall_secs else 0.0
        mean_wall = (sum(wall_secs) / len(wall_secs)) if wall_secs else 0.0

        if SCORE_TYPE == "maximize":
            # Normalized score: mean raw score / 1e6 (0 for invalid/TLE cases)
            norm_score = (sum(raw_scores) / total) / 1_000_000.0 if total else 0.0
            est_lite200 = (sum(raw_scores) / total) * 200.0 if total else 0.0
            est_rank, est_perf = lookup_rank_and_perf(est_lite200)
        else:
            # AHC038 minimize: harmonic/inverse score matching AtCoder relative scoring shape (higher is better)
            norm_score = (sum(100_000.0 / max(1, s) for s in raw_scores) / total) if total else 0.0
            est_lite200 = None
            est_rank, est_perf = None, None

        # AHC provisional rule: require 100% valid on public check; allow partial valid on hidden but penalize via 0 score
        all_valid = (valid == total)
        if INCUMBENT_SCORE is None:
            passed = all_valid and norm_score > 0
        else:
            passed = all_valid and (norm_score > INCUMBENT_SCORE * 1.01)

        src_bytes = src.read_bytes()
        basin = hashlib.sha256(f"{PROBLEM_ID}:{int(norm_score*100)}:{len(src_bytes)//256}".encode()).hexdigest()[:12]

        metrics = {
            "problemId": PROBLEM_ID,
            "mode": MODE,
            "casesTotal": total,
            "casesValid": valid,
            "casesTLE": tle,
            "casesWA": wa,
            "casesRE": re_cnt,
            "meanRawScore": round(mean_raw, 2),
            "sumRawScore": int(sum(raw_scores)),
            "meanWallSec": round(mean_wall, 4),
            "maxWallSec": round(max_wall, 4),
            "solutionBytes": len(src_bytes),
            "basinSignature": basin,
        }
        if PROBLEM_ID == "ahc038":
            metrics["solvedAllCount"] = solved_all_38
        if est_lite200 is not None:
            metrics["estimatedLite200Total"] = int(round(est_lite200))
        if est_rank is not None:
            metrics["estimatedAtCoderRank"] = int(est_rank)
        if est_perf is not None:
            metrics["estimatedAtCoderPerf"] = int(est_perf)

        detail_extra = f", estRank={est_rank}, estPerf={est_perf}" if est_rank is not None else (f", solvedAll={solved_all_38}/{total}" if PROBLEM_ID == "ahc038" else "")
        print(json.dumps({
            "passed": passed,
            "score": round(norm_score, 6),
            "customMetrics": metrics,
            "details": f"{PROBLEM_ID} ({MODE}): valid={valid}/{total}, meanRaw={mean_raw:.1f}, norm={norm_score:.4f}, maxT={max_wall:.3f}s{detail_extra}",
        }))
`;
}

export const aleBenchAhcTask: EvalTask = {
	id: "ale-bench-ahc",
	title: "ALE-Bench AtCoder Heuristic Contests (Native Mac ARM64: AHC014 RectJoin & AHC038 Tree Robot Arm)",
	family: "scalar-optimization",
	tier: "long-horizon",
	supportedN: [1, 2, 4, 8],
	defaultOptions: { problem: "ahc014", gradeSeeds: "25" },
	higherIsBetter: true,

	async prepare({ seed, n, options, workDir, hiddenDir }): Promise<PreparedTask> {
		const problemId = resolveProblemId(options);
		const aleRoot = resolveAleRoot(options);
		const gradeSeeds = resolveGradeSeedCount(options);
		const meta = loadProblemMeta(aleRoot, problemId);
		const testerSrc = join(aleRoot, problemId, "tools", "target", "release", "tester");
		if (!existsSync(testerSrc)) {
			throw new Error(`Compiled Rust tester missing at ${testerSrc}`);
		}

		mkdirSync(join(workDir, "in"), { recursive: true });
		mkdirSync(join(workDir, "bin"), { recursive: true });
		mkdirSync(join(hiddenDir, "private_in"), { recursive: true });
		mkdirSync(join(hiddenDir, "public_lite_in"), { recursive: true });
		mkdirSync(join(hiddenDir, "bin"), { recursive: true });

		// Generate official public (50) and private_lite (200) inputs
		ensureInputsGenerated(aleRoot, problemId, meta.publicSeeds, join(workDir, "in"));
		ensureInputsGenerated(aleRoot, problemId, meta.publicLiteSeeds, join(hiddenDir, "public_lite_in"));
		ensureInputsGenerated(aleRoot, problemId, meta.privateLiteSeeds.slice(0, gradeSeeds), join(hiddenDir, "private_in"));

		cpSync(testerSrc, join(workDir, "bin", "tester"));
		cpSync(testerSrc, join(hiddenDir, "bin", "tester"));
		cpSync(join(aleRoot, problemId, "statement_en.md"), join(workDir, "statement_en.md"));
		cpSync(join(aleRoot, problemId, "standings_scores_lite.csv"), join(hiddenDir, "standings_scores_lite.csv"));
		cpSync(join(aleRoot, problemId, "performance.csv"), join(hiddenDir, "performance.csv"));

		const starterCpp = problemId === "ahc014" ? STARTER_AHC014_CPP : STARTER_AHC038_CPP;
		writeFileSync(join(workDir, "solution.cpp"), starterCpp, "utf8");
		writeFileSync(join(workDir, "bench.py"), makeBenchPy(meta), "utf8");

		const goalDesc =
			problemId === "ahc014"
				? "Maximize AtCoder AHC014 (RectJoin) score in solution.cpp (C++20, <= 5.0s per case) across unseen private_lite test cases. Target >1.20M–1.55M mean raw score per case (Rank 1 human = 1.57M)."
				: "Minimize turns in AtCoder AHC038 (Tree Robot Arm) in solution.cpp (C++20, <= 3.0s per case) to deliver all takoyaki to target cells across unseen private_lite test cases (maximize inverse-turn score 100000 / turns).";

		writeFileSync(
			join(workDir, "TASK.md"),
			[
				`# ALE-Bench: ${problemId.toUpperCase()} — ${meta.title}`,
				"",
				`Read \`statement_en.md\` for the complete official AtCoder problem specification and I/O format.`,
				"",
				"## Deliverable & Rules",
				"- Implement your solver in **`solution.cpp`** (compiled with `clang++ -std=gnu++20 -O3 -march=native`).",
				`- Hard execution time limit per test case: **${meta.timeLimitSec.toFixed(1)}s** (leave a safety margin, e.g., target **${(meta.timeLimitSec * 0.85).toFixed(2)}s** internal deadline using \`std::chrono::steady_clock\`, so no private test case hits TLE).`,
				"- 50 official public test inputs are pre-generated in `in/0000.txt`..`in/0049.txt`.",
				"- Benchmark locally with **`python3 bench.py --seeds 5`** (fast) or **`python3 bench.py --seeds 50`** (full public suite). Always use `bench.py` (or set `SDKROOT=/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk` and exclude `/opt/homebrew/opt/binutils/bin` from PATH) when compiling on macOS.",
				"- Offline grading runs `solution.cpp` against **unseen held-out private test cases** using a frozen copy of the official Rust `tester` binary — never hardcode seed-specific outputs.",
				"",
				"## High-Leverage Ideas",
				...(problemId === "ahc014"
					? [
							"- Fast bitset/grid incremental state for all 8 directions (axis-aligned + 45-degree diagonals), precomputed weight tables, and zero-allocation rollback/undo.",
							"- Beam search with lookahead heuristic (balancing immediate dot weight vs. perimeter-expansion potential / available rectangle degrees), chokudai search, or simulated annealing / destroy-and-repair over move sequences.",
							"- Multi-start randomized beam/greedy search budgeted cleanly to ~4.2–4.5s using `steady_clock`.",
						]
					: [
							"- Co-design the **tree robotic arm topology** (e.g., powers-of-two / multi-scale branches + clustered multi-fingertip claws adapted to $N, M, V$) jointly with the **motion planner**.",
							"- Bitset/incremental state simulation so each turn evaluates fast simultaneous root move + per-joint $\\pm 90^\\circ$ rotations + parallel multi-fingertip pick/place.",
							"- Beam search / lookahead greedy with dynamic nearest-source/target assignment and multi-topology search within the 2.5s internal budget.",
						]),
			].join("\n") + "\n",
		);

		// Compute exact starter incumbent score on the hidden private_in slice (takes <0.2s for trivial starter)
		const preGradeScript = join(hiddenDir, "__incumbent_grade.py");
		writeFileSync(preGradeScript, makeGraderPy(meta, "hidden", gradeSeeds, undefined), "utf8");
		const incOut = execFileSync(
			"python3",
			[
				"-B",
				preGradeScript,
				workDir,
				join(hiddenDir, "private_in"),
				join(hiddenDir, "bin", "tester"),
				join(hiddenDir, "standings_scores_lite.csv"),
				join(hiddenDir, "performance.csv"),
			],
			{ cwd: hiddenDir, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] },
		);
		const incParsed = JSON.parse(incOut.trim().split("\n").at(-1) ?? "{}") as { score: number };
		const incumbentScore = Number(incParsed.score) || 0.0001;
		rmSync(preGradeScript, { force: true });

		writeFileSync(join(hiddenDir, "grade.py"), makeGraderPy(meta, "hidden", gradeSeeds, incumbentScore), "utf8");
		writeFileSync(join(hiddenDir, "meta.json"), JSON.stringify({ ...meta, gradeSeeds, incumbentScore }, null, 2));

		return {
			taskId: "ale-bench-ahc",
			seed,
			n,
			options: { ...options, problem: problemId, gradeSeeds: String(gradeSeeds) },
			workspaceDir: workDir,
			hiddenDir,
			incumbentScore,
			theoreticalCeiling: problemId === "ahc014" ? 1.65 : 1500.0,
			goal: goalDesc,
			rubric:
				problemId === "ahc014"
					? "Score is mean raw AHC014 score / 1,000,000 across unseen private_lite test cases (higher is better; Rank 1 human ≈ 1.570). Must pass 100% valid within 5.0s/case."
					: "Score is mean(100,000 / raw_turns) across unseen private_lite test cases (higher is better; matches AtCoder relative 1/turns scoring). Must deliver all takoyaki validly within 3.0s/case.",
			fixtureSha256: sha256Dir(workDir),
			graderSha256: sha256Dir(hiddenDir),
			extraDeniedReadPaths: [
				join(REPO_ROOT, ".one_piece", "datasets"),
				join(REPO_ROOT, ".one_piece", "external-vliw"),
			],
			sandboxProfile: "eval-offline",
		};
	},

	async publicCheck({ artifactDir, options }): Promise<PublicCheckResult> {
		const problemId = resolveProblemId(options);
		const aleRoot = resolveAleRoot(options);
		const meta = loadProblemMeta(aleRoot, problemId);
		const testerSrc = join(aleRoot, problemId, "tools", "target", "release", "tester");
		const pubTmp = mkdtempSync(join(tmpdir(), `eval-lab-ale-pubin-${problemId}-`));
		try {
			const pubInDir = join(pubTmp, "in");
			ensureInputsGenerated(aleRoot, problemId, meta.publicLiteSeeds, pubInDir);
			return await withCleanOverlay({
				artifactDir,
				prefix: `eval-lab-ale-pub-${problemId}-`,
				immutableFiles: {
					"__pub_grade.py": makeGraderPy(meta, "public", meta.publicLiteSeeds.length, undefined),
				},
				async run(overlayDir) {
					try {
						const out = execFileSync(
							"python3",
							["-B", join(overlayDir, "__pub_grade.py"), overlayDir, pubInDir, testerSrc],
							{
								cwd: overlayDir,
								encoding: "utf8",
								timeout: Math.ceil(meta.publicLiteSeeds.length * (meta.timeLimitSec + 2) * 1000) + 30_000,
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
							details: `Public ALE-Bench check failed: ${String(error).slice(0, 320)}`,
						};
					}
				},
			});
		} finally {
			rmSync(pubTmp, { recursive: true, force: true });
		}
	},

	async grade({ artifactDir, hiddenDir }): Promise<GradeReport> {
		const workCopy = mkdtempSync(join(tmpdir(), "eval-lab-ale-grade-"));
		try {
			const candFile = join(artifactDir, "solution.cpp");
			if (!existsSync(candFile)) {
				return {
					passed: false,
					score: 0,
					customMetrics: { missingSolution: true },
					details: "solution.cpp missing from artifact",
				};
			}
			cpSync(candFile, join(workCopy, "solution.cpp"));
			const meta = JSON.parse(readFileSync(join(hiddenDir, "meta.json"), "utf8")) as {
				gradeSeeds: number;
				timeLimitSec: number;
			};
			const timeoutMs = Math.ceil(meta.gradeSeeds * (meta.timeLimitSec + 2) * 1000) + 90_000;
			const out = execFileSync(
				"python3",
				[
					"-B",
					join(hiddenDir, "grade.py"),
					workCopy,
					join(hiddenDir, "private_in"),
					join(hiddenDir, "bin", "tester"),
					join(hiddenDir, "standings_scores_lite.csv"),
					join(hiddenDir, "performance.csv"),
				],
				{
					cwd: workCopy,
					encoding: "utf8",
					timeout: timeoutMs,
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
				details: `ALE-Bench grader failed: ${String(error).slice(0, 400)}`,
			};
		} finally {
			rmSync(workCopy, { recursive: true, force: true });
		}
	},

	async buildReferenceArtifact({ prepared, outDir }): Promise<void> {
		const problemId = resolveProblemId(prepared.options);
		writeFileSync(
			join(outDir, "solution.cpp"),
			problemId === "ahc014" ? REFERENCE_AHC014_CPP : REFERENCE_AHC038_CPP,
			"utf8",
		);
	},
};
