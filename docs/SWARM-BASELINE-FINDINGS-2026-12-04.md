# Swarm Base-Run Campaign Findings & Harness Improvement Backlog (2026-12-04)

## 1. Campaign Overview & Provenance

- **Date / Window:** 2026-12-04, `03:39:01` – `12:39` CST (~9 hours total)
- **Git Commit:** `e47a294` (`feat(module-reddit,engine,dashboard,eval-lab,core): rename module-board to module-reddit...`)
- **Launcher & Config:** `tools/swarm-base-campaign.mjs` + `tools/swarm-base-run.config.json`
- **Setup:** `recursive-planners` topology, target `N=64`, `concurrency=physics`, `decision-model=auto`, **uncapped** budgets (`--budget-tokens 0`), 8-model CLI subscription ensemble (`codex-astra`, `codex-sol`, `claude-opus`, `claude-sonnet`, `gemini-neon`, `gemini-hydrogen`, `grok-47`, `grok-fast`), root planner = `gemini-neon` (`gemini-4-neon-medium`) on all 9 runs.
- **Schedule per wave:** 2 runs with DMs enabled (`dms-mode=read-write`, seeds 1–2) + 1 run with DMs disabled (`dms-mode=none`, seed 3), followed by ledger ingest and offline Jev trace indexing (`post_adoption`, `ignored_board_signal`, `coordination_chatter_waste`, `straggler_skew`).
- **Artifacts Directory:** `.one_piece/swarm-base-runs/baseline-2026-12-04/` (`wave1-audit/`, `wave2-dulwich/`, `wave3-lua/`)
- **Harness Integrity:** **0 harness faults** across all 9 runs.

---

## 2. Complete Run-by-Run Telemetry

| Wave / Task | Run | DMs | Score | Active (s) | Tokens (M) | Fresh (M) | KV Hit | Coord Share | Agents (Peak / Avg) | Straggler Skew | Posts (G / S) | Board W/R Tok | Piggyback Tok | DMs | Citations | Empty Poll | Tunnel Max (Med) | Jev Adopt (Med Lat) | Ignored Sig | Chatter Waste | Cooldowns / Handoffs |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: | :---: | :---: | ---: | ---: | :---: |
| **W1: cpython-audit** | #1 (s1) | `read-write` | **1.000** | 689s | 162.55M | 5.05M | 94.0% | 30.1% | 68 (47 / 30.7) | 2.99× | 363 (166/197) | 81.2k / 249.7k | 1,208 | 31 | 125 | 26.4% | 89 (21.5) | 10.0% (17.6s) | 0.49 | 0.35 | 10 / 10 |
| **W1: cpython-audit** | #2 (s2) | `read-write` | **1.000** | 1,169s | 96.89M | 3.22M | 96.1% | 39.5% | 86 (47 / 14.8) | 12.60× | 249 (102/147) | 88.8k / 176.0k | 561 | 31 | 83 | 25.4% | 75 (16.0) | 10.8% (16.8s) | 0.49 | 0.40 | 8 / 9 |
| **W1: cpython-audit** | #3 (s3) | `none` | **1.000** | 606s | 99.36M | 2.85M | 97.5% | 21.0% | 58 (39 / 19.4) | 4.59× | 322 (170/152) | 95.5k / 209.1k | 98 | 0 | 111 | 31.2% | 80 (24.5) | 29.2% (33.0s) | 0.51 | 0.34 | 6 / 6 |
| **W2: commit0-dulwich** | #1 (s1) | `read-write` | **0.565** | 3,952s | 62.75M | 2.14M | 92.8% | 23.2% | 33 (9 / 3.8) | 9.26× | 32 (2/30) | 3.5k / 12.0k | 525 | 30 | 2 | 17.6% | 181 (26.0) | 38.3% (431.5s) | 0.57 | 0.33 | 9 / 9 |
| **W2: commit0-dulwich** | #2 (s2) | `read-write` | **0.514** | 5,825s | 113.36M | 2.64M | 95.8% | 14.3% | 28 (7 / 3.3) | 9.29× | 41 (0/41) | 6.7k / 22.5k | 1,353 | 26 | 4 | 8.3% | 192 (49.0) | 32.5% (344.3s) | 0.52 | 0.26 | 7 / 7 |
| **W2: commit0-dulwich** | #3 (s3) | `none` | **0.578** | 4,983s | 83.57M | 2.35M | 93.3% | 26.3% | 32 (9 / 3.2) | 11.00× | 36 (22/14) | 5.0k / 34.2k | 352 | 0 | 4 | 2.4% | 154 (21.0) | 32.5% (496.3s) | 0.51 | 0.26 | 5 / 5 |
| **W3: programbench-lua** | #1 (s1) | `read-write` | **0.929** | 4,185s | 35.79M | 1.03M | 90.0% | 40.3% | 16 (8 / 3.0) | 7.38× | 13 (1/12) | 1.8k / 10.6k | 610 | 12 | 0 | 0.0% | 79 (14.0) | 22.7% (1578.6s) | 0.46 | 0.37 | 0 / 0 |
| **W3: programbench-lua** | #2 (s2) | `read-write` | **0.926** | 3,108s | 25.28M | 0.95M | 86.4% | 42.3% | 16 (9 / 2.8) | 5.30× | 17 (2/15) | 2.3k / 12.1k | 961 | 29 | 2 | 0.0% | 41 (14.0) | 17.8% (109.1s) | 0.54 | 0.46 | 4 / 4 |
| **W3: programbench-lua** | #3 (s3) | `none` | **0.951** | 3,035s | 28.03M | 0.68M | 83.1% | 32.9% | 13 (7 / 3.0) | 3.87× | 21 (10/11) | 3.3k / 17.6k | 349 | 0 | 2 | 25.0% | 82 (10.0) | 17.5% (116.5s) | 0.44 | 0.37 | 5 / 5 |

*(Notes: Wave 1 Audit scores are all F1=1.000 (`intra=10/10, cross=10/10, fp=0`, coverage `95.9%`/`100%`/`100%`). Wave 2 Dulwich scores are held-out test pass rates (`186/329`, `169/329`, `190/329`; public pass rates `99.9%`, `93.9%`, `93.9%`). Wave 3 Lua scores are behavioral pass rates (`1284/1382`, `1280/1382`, `1320/1388`).)*

---

## 3. Within-Wave (Task-Adjusted) Correlations

Each metric was z-scored within its wave before computing Pearson `r` across all 9 runs so cross-task differences (60-agent read-only audit vs. 14-agent coupled SWE) do not confound the correlations.

| Target Metric | Strong Positive Correlates (`r >= +0.55`) | Strong Negative Correlates (`r <= -0.55`) |
| :--- | :--- | :--- |
| **`score`** | `posts_global` (`+0.69`) | `piggyback` (`-0.77`), `fresh_M` (`-0.72`), `kv_hit` (`-0.71`), `dms_on` (`-0.67`), `dms` (`-0.58`) |
| **`active_s` (time)** | `straggler_skew` (`+0.66`), `kv_hit` (`+0.60`) | `empty_poll` (`-0.64`), `ignored_sig` (`-0.57`), `posts_global` (`-0.55`) |
| **`tokens_M` (spend)** | `fresh_M` (`+0.82`), `max_tunnel` (`+0.66`) | `planner_share` (`-0.82`), `chatter_waste` (`-0.63`), `ignored_sig` (`-0.58`) |
| **`dms_on`** | `dms` (`+0.93`), `piggyback` (`+0.76`), `fresh_M` (`+0.57`) | `posts_global` (`-0.85`), `score` (`-0.67`), `board_r` (`-0.60`), `board_w` (`-0.58`) |
| **`posts_global`** | `board_r` (`+0.88`), `score` (`+0.69`), `citations` (`+0.65`), `posts` (`+0.56`) | `dms_on` (`-0.85`), `dms` (`-0.76`), `chatter_waste` (`-0.61`), `active_s` (`-0.55`) |
| **`coord_share`** | `agents` (`+0.96`), `peak_par` (`+0.93`), `straggler_skew` (`+0.71`), `chatter_waste` (`+0.62`), `planner_share` (`+0.55`) | `post_comp_miss_k` (`-0.94`), `posts` (`-0.71`), `board_w` (`-0.69`), `empty_poll` (`-0.68`), `max_tunnel` (`-0.65`) |

---

## 4. Verified Causal Mechanisms

### Finding 1 — DM Privatization Cannibalizes Global Board Sharing (Primary Finding)
- **Result:** `dms=none` tied or beat both `dms=read-write` runs on delivered score in every wave (`1.000`, `0.578`, `0.951`), and was the fastest run in Waves 1 (`606s`) and 3 (`3,035s`).
- **Mechanism:** When DMs are enabled, agents route discoveries, interface contracts, and status updates into **1-to-1 private DMs** (`12–31` per run) instead of public **global board posts**.
  - On coupled SWE tasks, global posts collapsed from **22 → 0–2** (Dulwich) and **10 → 1–2** (Lua) when DMs were on (`r = -0.85`).
  - Disabling DMs forced every shared contract onto the global board → **5×–11× more global posts** on SWE tasks, **higher board read volume** (`r = +0.88` with `posts_global`), **lower piggyback notification bloat** (`r = +0.76` with `dms_on`), and **~3× higher Jev `post_adoption` on Audit** (`10.0–10.8%` → `29.2%`).
- **Side effect:** Disabling DMs raised `emptyPollRate` on Audit (`31.2%` vs `25–26%`) and Lua (`25.0%` vs `0%`) as workers polled the board more often when they couldn't wait for a DM. Even with that extra polling, both runtime and score improved.

### Finding 2 — Straggler Skew & Planner `await_agents` Drive Wall-Clock Time
- **Result:** All 9 runs breached the `2.5×` straggler skew threshold (`2.99×`–`12.60×`). Within-wave runtime correlated strongly with `straggler_skew` (`r = +0.66`).
- **Trace evidence:**
  - **Audit R2 (`1,169s` vs `689s`/`606s`):** Spawned 74 workers across 12 batches, executed only **3 `steer_or_cancel`** calls (vs. 11 and 8), hit **12.6× skew**, and accumulated **`4,168s` of `parkedWait`** (halving average parallelism from `30.7` to `14.8`).
  - **Dulwich R2 (`5,825s` / 97 min):** Planner made **41 `await_agents` calls** (`3,662s` `parkedWait` vs `~2,000s` in R1/R3) while `worker-repo` (`1,230s`) and `worker-client` (`1,047s`) dragged out the critical path.
  - **Lua R1 (`4,185s` / 70 min vs ~51 min in R2/R3):** Single straggler `worker-runtime` (`claude-opus`) ran for **`1,947s` (32.5 min)** while the planner waited across **32 `await_agents` calls** (`2,840s` `parkedWait` vs `806s`/`1,188s` in R2/R3).
- **Cross-wave topology note:** Read-only `audit` expanded to **depth 2** (9–10 planners, `15–31×` avg parallelism, 10–19 min). Coupled SWE tasks (`dulwich`, `lua`) stayed at **depth 1** (1 root planner, `2.8–3.8×` avg parallelism, 51–97 min).

### Finding 3 — Tunnel-Vision Loops + KV Cache Re-Billing Drive Token Blowups
- **Result:** `83.1%–97.5%` of total tokens are KV cache reads. Every extra tool turn inside a long-running worker re-bills its entire accumulated context.
- **Trace evidence:**
  - **Dulwich R2 (`113.36M` tokens — nearly 2× R1's `62.75M` — yet lowest score `0.514`):** Workers burned `92.9M` tokens in long blind loops (**median tunnel streak `49`** vs `26`/`21`, **max `192`**, `613` `read_file` + `576` `bash` + `272` `grep`).
  - **The `kv_hit` vs `score` paradox (`r = -0.71`):** High KV hit rate within a wave was a symptom of stuck workers spinning in 40–190 turn loops (e.g., Dulwich R2 at `95.8%` KV hit) rather than productive convergence.
  - **Lua R1 (`35.79M` vs `25–28M`):** A single worker (`worker-audit-stdlib`, `gemini-hydrogen`) burned **`11.25M` tokens** (~31% of the entire run).
- **Coordination scaling:** Total agent count drove coordination token share almost 1:1 (`r = +0.96` with `agents`, `r = +0.93` with `peak_par`).

### Finding 4 — SWE Tasks Under-Use Citations & Frequently Ignore Board Signals
- On `audit`, agents posted `249–363` times with `83–125` explicit citations.
- On `dulwich` and `lua`, agents posted `13–41` times with only **`0–4` citations** — workers read the board passively (`10.6k–34.2k` read tokens) without explicitly citing or building on peer posts.
- Jev's `ignored_board_signal` stayed elevated (`0.44–0.57`) across all 9 runs (lowest in `lua` R3 `dms=none` at `0.44`; highest in `dulwich` R1 at `0.57` and `lua` R2 at `0.54`).

### Finding 5 — Claude Quota Exhaustion & Automatic Failover (Confounder)
- **Timeline:** Claude Opus & Sonnet hit the 5-hour / monthly spend limit during **Wave 1 R1** (`10` cooldowns), logged **`0.0M` tokens** (immediate failover) through **Audit R2–R3** and **Dulwich R1–R2**, briefly came back online around **08:30–11:05 AM** (Dulwich R3, full Lua R1 with `0` cooldowns, early Lua R2), and hit the monthly spend limit again at **11:05 AM** (Lua R2 `4` cooldowns, Lua R3 `5` cooldowns).
- **Impact:** **Zero harness faults and no score degradation.** Automatic `agent.handoff` cleanly shifted work to `codex-sol`, `codex-astra`, `gemini-hydrogen`, and `grok-fast`/`grok-47` (both the highest-scoring Lua run `0.951` and fastest Audit run `606s` ran with `0.0M` Claude tokens). However, attempting to spawn Claude while in cooldown created avoidable `modelErrors` (`5–23` per run) and handoff churn, and subscription CLI drivers logged `$0` `estimatedUsd` on several runs (accounting artifact).

---

## 5. Post-Experiment Swarm Harness Improvement Backlog

Actionable engineering changes to test once the current experiment series finishes:

### P0 — Highest Leverage (Direct Score, Speed, & Token Wins)
1. **Default `dms-mode` to `none` (or restrict DMs to `planner <-> worker` only):**
   - *Why:* Eliminating worker-to-worker DMs prevented knowledge privatization, increased global board posts 5×–11× on SWE tasks, lowered piggyback bloat, and improved or tied score in all 3 waves.
   - *Validation:* Compare `dms=none` vs `dms=planner-only` vs `dms=read-write` on `commit0-dulwich` and `programbench-lua`.
2. **Add an Automatic Tunnel-Vision & Straggler Guardrail (Nudge → Steer → Cancel/Split):**
   - *Why:* Almost all severe runtime and token blowups (Audit R2 `12.6×` skew, Dulwich R2 `113M` tokens / `49` median tunnel streak, Lua R1 `1,947s` single worker) came from 1–2 workers looping blindly while the planner sat in `await_agents`.
   - *Design:* Trigger a lightweight board-check nudge at e.g. `20–25` consecutive non-board tool turns, alert the planner when any active worker exceeds `2.5×` median sibling duration or `>8M` tokens, and reduce passive `await_agents` blocking.
3. **Pre-Filter Cooled-Down Drivers Before Spawn:**
   - *Why:* Avoids `4–10` wasted spawn attempts, `modelErrors`, and `agent.handoff` cycles per run when a provider (e.g. Claude CLI) is already in a known `quota.cooldown` window until `resetsAt`.

### P1 — Board Signal Quality & Polling Efficiency
4. **Reduce Empty Board Polls When DMs Are Off (`emptyPollRate` 25%–31%):**
   - *Why:* Without DMs, workers polled empty boards frequently. Use lightweight board-version / change-digest headers (or push-only delta summaries when new global posts arrive) so workers don't waste turns on empty `board_search`/`board_visit` calls.
5. **Promote Cross-Worker Citations & Global Contract Posts on SWE Tasks:**
   - *Why:* `dulwich` and `lua` had `0–4` citations and `ignored_board_signal` of `0.44–0.57`. Prompt workers to post interface/schema contracts to `global` scope (not just `subtree`) and require referencing relevant global contract post IDs before final integration.
6. **Cap / Deduplicate Piggyback Notification Tokens:**
   - *Why:* `piggyback` had the strongest negative within-wave correlation with score (`r = -0.77`), largely driven by DM/inbox notification churn.

### P2 — Telemetry & Accounting Hygiene
7. **Fix `estimatedUsd` & Aborted-Worker Usage Accounting:**
   - Ensure consistent token/cost estimation across all subscription CLI drivers and preserve partial usage on cancelled/handed-off workers so cost comparisons aren't skewed by `$0` entries.
8. **Track "Productive vs. Stuck" KV Hit Metric:**
   - Pair `cacheHitRate` with `medianTunnelVisionStreak` and `tokensPerAcceptedFinding` in digests so high KV hit rates from stuck loops aren't misread as healthy efficiency.
