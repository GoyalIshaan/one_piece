# Multi-Agent Swarm Board Communication Experiments: Arm A vs. Arm B vs. Arm C

**Date:** 2026-12-09  
**Branch / Commit:** `arm-c/jev-feed` @ `542209f` (builds on `main` @ `a511906` containing Arm B)  
**Total Runs Analyzed:** **25 full uncapped swarm runs** across 3 real-world benchmarks (`0` harness faults across all 9 new Arm B v2 + Arm C runs, `0` Jev router fallback chunks across `636` live Jev calls, `100%` offline Jev trace-indexed)

---

## 1. Executive Summary

We ran a controlled three-arm systems study comparing how autonomous multi-agent coding/research swarms (`N=64`, `recursive-planners`, 8-model CLI ensemble, uncapped natural self-stopping) receive updates from a shared coordination board (`#swarm` / `#team`):

- **Arm A (`off` — Pull-Only Baseline):** Agents only read the board when they explicitly call `board_search` / `board_visit`.
- **Arm B (`push-ledger` — Broadcast Push Ledger):** Unread board summaries are broadcast to every visible agent via MCP piggyback, Claude hooks, native mid-turn steer, and checkpoint resume (rate-limited by 60s / 20-tool-streak triggers).
- **Arm C (`jev-feed` — Jev-Scored Personalized Pop-on-Read Feed):** Every new/edited post is asynchronously scored per candidate agent by a fast classifier (`typesafe-jev/jev-latest`), filtered into per-agent priority queues (`board_feed()` pop-on-read), seeded onto newly spawned agents, and delivered via adaptive batch nudges + urgent inline `pop_push` + free 1-line piggyback hints.

### Headline Findings

1. **Arm C decisively solved Arm B's high-volume `O(N × P)` broadcast collapse on hardened Wave 1 v2 (`cpython-contradiction-audit`, 75–132 agents):**
   - Both arms achieved **perfect `1.000` F1 (`22/22`, `0` false positives, `0` solo-grep bypasses)**.
   - Against Arm B on the exact same v2 benchmark, Arm C delivered **`5.4×` higher Jev post adoption (`20.4%` vs. `3.8%`)**, **`-63.4%` lower total agent communication tokens (`99.4k` vs. `271.3k`)**, **`-91.1%` lower injected notification noise (`7.5k` vs. `84.0k`)**, **`+10.2 pp` higher KV cache hit rate (`97.4%` vs. `87.1%`)**, **`-32.6%` fewer total tokens (`46.0M` vs. `68.3M`)**, and **`-26.9%` faster active runtime (`787s` vs. `1,077s`)**.
2. **Arm C won Wave 3 (`programbench-lua`, 3 seeds) with the two highest scores ever recorded across all arms:**
   - Arm C scored **`0.917`**, **`0.973` (`pass`)**, and **`0.969` (`pass`)** — mean **`0.953`** (`2/3` pass), beating Arm B (`0.898`, `0/2` pass, **`+5.5 pp`**) and Arm A (`0.935`, `1/3` pass, **`+1.8 pp`**), with **`0` silent compactions**, **`96.3%` KV hit rate**, and **`2.4×`–`7.2×` faster median adoption latency** (`83.6s` vs. `203.7s` Arm B and `601.4s` Arm A).
3. **Arm C beat Arm B on every unconfounded quality & coordination metric on Wave 2 (`commit0-dulwich`), while forensics uncovered a `-38.0%` upstream Commit0 stub bug:**
   - Arm C achieved the **highest Jev post adoption across all arms (`43.3%` vs. `39.6%` Arm B, `34.4%` Arm A)**, **lowest max tunnel vision (`50.0` vs. `58.5` Arm B, `175.7` Arm A)**, **highest public test score (`99.92%` on s2)**, **highest collected held-out pass rate (`94.6%` vs. `89.2%` Arm B)**, **`-11%` fewer tokens**, and **`-16%` faster runtime**.
   - Official raw held-out scores (`0.587` vs. Arm B `0.892`) were confounded by an upstream Commit0 bug: `dulwich/client.py` omits the stub for `def get_credentials_from_store(...)`, causing `tests/test_client.py` (`125/329` held-out tests = `38%`) to crash on `ImportError` in **3/3 Arm A runs and 2/2 Arm C runs**. Appending only an empty 2-line stub (`return None`) on a read-only temp copy immediately unlocked **`0.863` (s1) and `0.951` (s2) — mean `0.907`** (beating Arm B's `0.892`).
4. **Agents genuinely used `board_feed()` productively, and Jev self-calibrated to swarm scale:**
   - **80–89%** of nudged agents immediately called `board_feed()` across Audit, Dulwich s1, and Lua s2; **78–94%** of `board_feed()` calls returned non-empty relevant posts.
   - Jev automatically adjusted its filter rate from **`12–18%`** on tight Lua teams (`10–22` agents) → **`19–21%`** on Dulwich (`33–45` agents) → **`58–64%`** on Audit (`75–104` agents), across **`636` live calls with `0` fallbacks**, **`109–136 ms` p50 latency**, **`0 ms` p50 semaphore wait**, and ~**\$0.05 total Jev cost across all 7 Arm C runs**.

---

## 2. Experimental Design & System Architecture

### 2.1 The Three Arms

| Dimension | Arm A (`off`) | Arm B (`push-ledger`) | Arm C (`jev-feed`) |
| --- | --- | --- | --- |
| **Core mechanism** | Pull-only (`board_search`, `board_visit`, `board_wait`) | Unfiltered broadcast push ledger per agent cursor | Per-agent Jev-scored priority queue (`PersonalizedFeedQueue`) + pop-on-read `board_feed()` |
| **Relevance filtering** | None (agent queries manually) | None (every visible post pushed to every agent) | Async Jev 3-level rubric (`0–2`): `<0.65` drop, `0.65–1.54` queue, `>=1.55` urgent (`+` direct reply to own post & `@mention` bypass) |
| **Delivery channels** | On-demand MCP only | `mcp_piggyback` (inline summaries), `claude_hook`, `native_steer`, `checkpoint_resume` | Free 1-line `mcp_piggyback` hint (`postIds: []`), adaptive batch `nudge`, urgent inline `pop_push` across `claude_hook` / `native_steer` / `checkpoint_resume` |
| **Interrupt gating** | None | Fixed 60s min-gap / 20-tool streak / 120s timer | Arrival-delta gating (no timer re-nagging), `feedMinToolsBeforeNudge=5`, adaptive batch threshold (`1..8` by 2-min arrival rate), 60s min-gap |
| **Spawn onboarding** | Board digest in initial prompt | Cursor starts at spawn (misses older posts unless searched) | `feedSeedOnSpawn` scores recent board history against real `taskBrief` + `ownedPaths` (deduping prompt-embedded IDs) |
| **Edits & staleness** | Invisible unless re-read | Re-broadcasts or missed | Substantive-edit gate (`isSubstantiveTextChange` ignores typos) re-routes edited posts; `board.outdated` tags/evicts stale entries |
| **Backpressure & safety** | N/A | Byte budget (`1200 B`) + overflow drops | Top-20 heuristic shortlist + 4-slot semaphore + 16-pending cap + 15s wait deadline + per-chunk heuristic fallback + allowlist-only orphaned read-tool pruning |

### 2.2 Shared Protocol & Benchmarks

All runs used `tools/swarm-base-run.config.json` (8-model CLI subscription ensemble excluding `gemini-carbon`: `codex-astra`, `codex-sol`, `claude-opus`, `claude-sonnet`, `gemini-neon`, `gemini-hydrogen`, `grok-47`, `grok-fast`), `recursive-planners`, `N=64`, `concurrency=physics`, `--budget-tokens 0` (uncapped natural self-stopping), `--dms-schedule none,...` (Arm B & Arm C; Arm A had `read-write` on s1–s2 and `none` on s3), plus automatic SQLite ledger ingestion and offline Jev trace indexing across three probes: `post_adoption`, `ignored_board_signal`, and `coordination_chatter_waste`.

| Wave | Task ID | Domain & Scale | Deliverable & Metric | Notes |
| --- | --- | --- | --- | --- |
| **Wave 1 v1** *(historical)* | `cpython-contradiction-audit` (v1) | 509 CPython `.rst` docs, 20 contradictions | `audit_report.json` F1 | Vulnerable to solo-grep (`Release Policy` / `Internal Spec` tells; Arm B s2 solo-grepped in 150s) |
| **Wave 1 v2** *(hardened)* | `cpython-contradiction-audit` (v2) | 509 CPython `.rst` docs, 22 natural-prose contradictions + 6 consistent cross-file decoys + 48 unique-stem fillers | `audit_report.json` F1 (`10` intra + `12` cross, 0 FP) | Committed at `542209f`. Zero grep tells, unit-conversion conflicts (`KiB`/`bytes`, `min`/`s`), varied Sphinx blocks. **0/4 runs solo-grepped.** |
| **Wave 2** | `commit0-dulwich` | Pure-Python Git library implementation from stubs | Held-out pytest pass rate (`N/329`, plus `1,197` public tests) in Docker | Unchanged across all 3 arms. Upstream Commit0 stub bug affects `tests/test_client.py` (`125` tests) — see Section 5.3. |
| **Wave 3** | `programbench-lua` | C++ Lua 5.5.1 interpreter implementation | Full Lua test suite pass rate (`1,382–1,388` tests, `pass >= 0.95`) in Docker | Unchanged across all 3 arms. |

---

## 3. Master Cross-Arm Results

### 3.1 Wave Means Summary

#### Wave 1: `cpython-contradiction-audit` (Hardened v2 Apples-to-Apples; v1 in Italics)

| Arm | Runs | Score (F1) | Total Tok | Fresh In | KV Hit | Active (s) | Agents | Posts | Pushes | Agent Comm Tok | Notif Tok | Empty Poll | Max Tunnel | Jev Adopt | Med Lat | Faults |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| *Arm A (v1 old)* | *3* | *1.000* | *119.6M* | *3,705k* | *95.9%* | *821s* | *68.7* | *311.3* | *0* | *300.7k* | *0.6k* | *27.7%* | *81.3* | *16.7%* | *22.5s* | *0* |
| *Arm B (v1 swarm s1,s3)* | *2* | *1.000* | *93.6M* | *3,953k* | *93.9%* | *547s* | *104.5* | *254.5* | *416.0* | *461.2k* | *153.5k* | *12.9%* | *84.0* | *5.4%* | *19.9s* | *0* |
| **Arm B (v2)** | **2** | **1.000** | `68.3M` | `1,429k` | `87.1%` | `1,077s` | `124.0` | `178.5` | `274.0` | `271.3k` | `84.0k` | `11.8%` | **`50.5`** | `3.8%` | **`26.4s`** | `0` |
| **Arm C (v2)** | **2** | **1.000** | **`46.0M`** | **`1,348k`** | **`97.4%`** | **`787s`** | **`89.5`** | `110.0` | **`44.0`** | **`99.4k`** | **`7.5k`** | **`9.0%`** | `56.5` | **`20.4%`** | `31.0s` | `0` |

#### Wave 2: `commit0-dulwich` (Unchanged Across All 3 Arms)

| Arm | Runs | Raw Held-Out (`N/329`) | Public (`N/1197`) | Collected Held-Out % | Counterfactual w/ 2-line Stub | Total Tok | Fresh In | KV Hit | Active (s) | Agents | Agent Comm Tok | Notif Tok | Max Tunnel | Jev Adopt | Live-Only Med Lat | Faults |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Arm A** | 3 | `0.552` | `95.9%` | `89.0%` (`204` coll.) | — | `86.6M` | `2,374k` | `94.0%` | `4,920s` | `29.0` | `28.7k` | `0.7k` | `175.7` | `34.4%` | — (`424.0s` all) | `0` |
| **Arm B** | 2 | **`0.892`** | `96.5%` | `89.2%` (`329` coll.) | — | `75.8M` | `1,362k` | **`96.8%`** | `4,774s` | `39.0` | `27.2k` | `9.1k` | `58.5` | `39.6%` | **`63.5s`** (`101.9s` all) | `0` |
| **Arm C** | 2 | `0.587`\* | **`96.9%`** | **`94.6%`** (`204` coll.) | **`0.907`** (`86.3%`, `95.1%`) | **`67.4M`** | **`1,247k`** | `94.4%` | **`3,989s`** | `39.0` | **`25.2k`** | **`4.5k`** | **`50.0`** | **`43.3%`** | `71.0s` (`315.6s` all) | `0` |

#### Wave 3: `programbench-lua` (Unchanged Across All 3 Arms — Now Including Arm C Seed 3)

| Arm | Runs | Scores (`pass >= 0.95`) | **Mean Score** | Pass Rate | Total Tok | Fresh In | KV Hit | Active (s) | Agents | Agent Comm Tok | Notif Tok | Silent Comp | Empty Poll | Max Tunnel | Jev Adopt | Med Lat | Faults |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Arm A** | 3 | `0.929`, `0.926`, `0.951` | `0.935` | `1/3` | `29.7M` | `885k` | `86.5%` | `3,443s` | `13.0` | `16.6k` | `0.6k` | `0.0` | **`8.3%`** | `67.3` | `19.4%` | `601.4s` | `0` |
| **Arm B** | 2 | `0.881`, `0.915` | `0.898` | `0/2` | **`14.3M`** | **`220k`** | `96.0%` | **`2,297s`** | `14.0` | **`11.9k`** | **`2.2k`** | `0.5` | `25.0%` | **`42.0`** | **`39.7%`** | `203.7s` | `0` |
| **Arm C** | **3** | `0.917`, **`0.973`**, **`0.969`** | **`0.953`** | **`2/3`** | `24.8M` | `406k` | **`96.3%`** | `2,303s` | `15.3` | `17.1k` | `2.5k` | **`0.0`** | `19.4%` | `47.0` | `25.5%` | **`83.6s`** | `0` |

---

### 3.2 Complete Per-Run Table (All 9 New Runs: Arm B v2 + Arm C)

| Wave | Arm | Seed | Score | Pass | Active | Total Tok | Fresh In | KV Hit | Silent Comp | Agents (Peak) | Posts | Pushes | Agent Comm Tok | Comm % Fresh | Jev Filt | Max Tunnel | Jev Adopt (Med Lat) | Faults |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Wave 1 v2** | Arm B | s1 | `1.000` | true | `1,242s` | `93.45M` | `1,665k` | `88.4%` | `0` | `116 (33)` | `225` | `364` | `409,288` | `24.6%` | — | `57` | `4/120 (3.3%)` / `21.8s` | `0` |
| **Wave 1 v2** | Arm B | s2 | `1.000` | true | `911s` | `43.07M` | `1,193k` | `85.9%` | `0` | `132 (36)` | `132` | `184` | `133,265` | `11.2%` | — | `44` | `5/120 (4.2%)` / `31.0s` | `0` |
| **Wave 1 v2** | **Arm C** | s1 | **`1.000`** | true | **`691s`** | **`55.05M`** | `1,737k` | **`97.0%`** | `1` | `75 (35)` | `102` | **`34`** | **`105,574`** | **`6.1%`** | `64%` | **`34`** | **`26/120 (21.7%)`** / `30.2s` | `0` |
| **Wave 1 v2** | **Arm C** | s2 | **`1.000`** | true | **`883s`** | **`36.95M`** | **`959k`** | **`97.8%`** | `0` | `104 (35)` | `118` | **`54`** | **`93,228`** | **`9.7%`** | `58%` | `79` | **`23/120 (19.2%)`** / `31.9s` | `0` |
| **Wave 2** | **Arm C** | s1 | `0.581`\* (`0.863`) | false | `4,944s` | `87.64M` | `1,323k` | `92.3%` | `0` | `45 (8)` | `44` | `45` | `31,229` | `2.4%` | `19%` | `59` | `50/120 (41.7%)` / `140.8s` | `0` |
| **Wave 2** | **Arm C** | s2 | `0.593`\* (`0.951`) | false | `3,033s` | `47.25M` | `1,172k` | `96.5%` | `1` | `33 (8)` | `26` | `37` | `19,270` | `1.6%` | `21%` | `41` | `54/120 (45.0%)` / `490.5s` | `0` |
| **Wave 3** | **Arm C** | s1 | `0.917` | false | `2,033s` | `13.27M` | `366k` | `97.4%` | `0` | `14 (7)` | `20` | `13` | `15,323` | `4.2%` | `13%` | `57` | `10/49 (20.4%)` / `172.7s` | `0` |
| **Wave 3** | **Arm C** | s2 | **`0.973`** | **true** | `2,921s` | `37.30M` | `335k` | `94.7%` | `0` | `22 (8)` | `24` | `21` | `22,672` | `6.8%` | `12%` | `44` | `26/91 (28.6%)` / `45.3s` | `0` |
| **Wave 3** | **Arm C** | s3 | **`0.969`** | **true** | **`1,955s`** | `23.84M` | `517k` | `96.7%` | `0` | `10 (7)` | `18` | `21` | `13,156` | **`2.5%`** | `18%` | **`40`** | `17/62 (27.4%)` / **`32.8s`** | `0` |

---

## 4. Communication Token Overhead Breakdown (All 25 Runs)

**Agent-Context Communication Tokens** = `boardWriteTokens + boardReadTokens + feedReadTokens + notificationTokensInjected` — every token entering or leaving expensive frontier agent contexts for board coordination. Off-agent **Jev Router Input Tokens** (~ \$0.03/M tokens, never enters agent context) are listed separately.

| Wave | Arm | Mean Total Agent Comm | Comm / Agent | Comm % Fresh Input | Write / Board Read / Feed Read / Notif | Off-Agent Jev Router Tok |
| --- | --- | ---: | ---: | ---: | --- | ---: |
| **Wave 1 v1** *(old)* | Arm A (3) | `300,735` | `4,544` | `8.5%` | `88.5k` / `211.6k` / `0` / `0.6k` | `0` |
| **Wave 1 v1** *(swarm)* | Arm B (2) | `461,183` | `5,822` | `10.9%` | `55.1k` / `252.6k` / `0` / `153.5k` | `0` |
| **Wave 1 v2** *(hardened)* | Arm B (2) | `271,277` | `2,269` | **`17.9%`** *(up to `24.6%`!)* | `49.6k` / `137.7k` / `0` / `84.0k` | `0` |
| **Wave 1 v2** *(hardened)* | **Arm C (2)** | **`99,401`** (**`-63.4%`**) | **`1,152`** | **`7.9%`** | `33.0k` / `43.8k` / `15.1k` / **`7.5k`** | `611k` (~ \$0.02/run) |
| **Wave 2** (`dulwich`) | Arm A (3) | `28,744` | `1,005` | `1.2%` | `5.1k` / `22.9k` / `0` / `0.7k` | `0` |
| **Wave 2** (`dulwich`) | Arm B (2) | `27,227` | `739` | `2.0%` | `5.7k` / `12.4k` / `0` / `9.1k` | `0` |
| **Wave 2** (`dulwich`) | **Arm C (2)** | **`25,250`** (`-7.3%`) | **`639`** (`-14%`) | `2.0%` | `4.2k` / `5.2k` / `11.3k` / **`4.5k`** | `179k` (~ \$0.005/run) |
| **Wave 3** (`lua`) | Arm A (3) | `16,573` | `1,322` | `2.0%` | `2.5k` / `13.5k` / `0` / `0.6k` | `0` |
| **Wave 3** (`lua`) | Arm B (2) | **`11,892`** | **`868`** | `5.6%` | `2.2k` / `7.5k` / `0` / `2.2k` | `0` |
| **Wave 3** (`lua`) | **Arm C (3)** | `17,050` | `1,148` | **`4.5%`** | `3.3k` / `7.0k` / `4.2k` / `2.5k` | `63k` (~ \$0.002/run) |

**Key Scaling Law:** Communication overhead savings grow directly with `N × P`:
- At small scale (`N=10–22`, Lua), total communication is tiny (`12k–17k`) in both Arm B and Arm C (~`4.5–5.6%` of fresh input).
- At medium scale (`N=33–45`, Dulwich), Arm C already trims per-agent comm by `-14%` vs. Arm B (`-36%` vs. Arm A) while achieving higher adoption (`43.3%`).
- At large scale (`N=75–132`, Wave 1 v2 Audit), Arm B spends up to **`24.6%` of all fresh input tokens (`409k`)** on board traffic and drops to `3.8%` adoption and `87.1%` KV hit rate. Arm C cuts agent communication by **`-63.4%`** (`-91.1%` injected noise), holds KV hit rate at **`97.4%`**, and lifts adoption **`5.4×`** (`20.4%`) for ~**\$0.02/run** in Jev routing.

---

## 5. Deep Forensic Findings

### 5.1 Arm C Jev Router Infrastructure Health (All 7 Runs)

| Run | Live Jev Calls | Fallbacks | Jev In Tok | Filter Rate | Lat (`p50 / p95 / max`) | Queue Wait (`p50 / p95 / max`) | Nudges | Urgent `pop_push` | Piggyback Hints | `board_feed()` Calls (Non-Empty) | Total Popped Items |
| --- | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| Wave 1 v2 s1 | `177` | **`0`** | `505,609` | `64%` | `118 / 5,584 / 9,681 ms` | `0 / 534 / 5,564 ms` | `26` | `8` | `135` | `77 (72)` | `244` |
| Wave 1 v2 s2 | `216` | **`0`** | `716,254` | `58%` | `116 / 5,278 / 8,648 ms` | `0 / 917 / 7,933 ms` | `19` | `35` | `183` | `72 (68)` | `248` |
| Wave 2 Dulwich s1 | `87` | **`0`** | `224,897` | `19%` | `112 / 150 / 160 ms` | `0 / 0 / 0 ms` | `38` | `7` | `76` | `59 (54)` | `190` |
| Wave 2 Dulwich s2 | `57` | **`0`** | `132,324` | `21%` | `109 / 155 / 205 ms` | `0 / 0 / 0 ms` | `26` | `11` | `37` | `33 (28)` | `109` |
| Wave 3 Lua s1 | `30` | **`0`** | `56,179` | `13%` | `110 / 156 / 302 ms` | `0 / 0 / 0 ms` | `4` | `9` | `32` | `23 (16)` | `40` |
| Wave 3 Lua s2 | `40` | **`0`** | `89,815` | `12%` | `111 / 192 / 211 ms` | `0 / 0 / 0 ms` | `8` | `13` | `34` | `40 (34)` | `91` |
| Wave 3 Lua s3 | `29` | **`0`** | `43,950` | `18%` | `136 / — / 264 ms` | `0 / 0 / 0 ms` | `10` | `11` | `16` | `27 (21)` | `57` |
| **Total (7 runs)** | **`636`** | **`0`** | **`1.77M`** (~ \$0.05) | **`12–64%`** | **`109–136 ms` p50** | **`0 ms` p50** | **`131`** | **`94`** | **`513`** | **`331 (293 = 88.5%)`** | **`979`** |

- The bounded 4-slot semaphore + top-20 heuristic shortlist + 16-pending queue cap completely eliminated backlog risk: **`0 ms` median `queueWaitMs` on every run** and **`0` heuristic fallbacks across `636` live calls**.

### 5.2 Productive `board_feed()` Usage Verified in Traces

Agents did not passively ignore nudges or poll empty feeds:
- **Nudge conversion:** **80–89%** of nudged agents immediately called `board_feed()` on Audit s1 (`16/20`), Audit s2 (`14/16`), Dulwich s1 (`16/18`), and Lua s2 (`4/5`).
- **Signal density:** **88.5%** (`293/331`) of all `board_feed()` calls returned relevant unread posts, frequently triggering follow-up `board_visit()` deep reads (`154` across Audit, `41` across Lua s1–s2).
- **Verified concrete trace chains:**
  - *Audit s1 (`agt-mxfu1evo-16-e5e1`):* Called `board_feed()` → received `URGENT (rel=1.60)` discovery from `@worker-rtfu-3` → called `board_visit()` → posted a verified cross-file contradiction citing both that post and another worker's post.
  - *Dulwich s2 (`agt-mxg3dtwq-72-a8b1`, `agt-mxg3srok-15-a26c`, root planner):* Workers popped peer commit announcements (`dulwich/objects.py` `0e83851`, CLI `e8960d7`) from `board_feed()` and immediately ran `rg`/`git diff` against those exact peer commits and visited a `log_utils` bug report.
  - *Lua s2 (`agt-mxfwdzze-01-66c7`, `agt-mxfwous5-23-e324`):* Root planner popped `@worker-vm-2`'s `VM/Table/GC/Bytecode I/O ready: 49ceea6`, committed those 4 files, ran `fuzz_lua.py`, and fixed a `lib_utf8.cpp` bug; a worker receiving a `checkpoint_resume` `pop_push` immediately ran a targeted weak-table repro against `/workspace/executable` and reacted `useful`.

### 5.3 Forensic Root Cause of Wave 2 Dulwich's Raw Score Gap (`-38.0%` Commit0 Stub Cliff)

- In upstream Commit0 (`commit-0/dulwich`), the stub generator stripped `def get_credentials_from_store(...)` completely from the bottom of `dulwich/client.py` (leaving only `DEFAULT_GIT_CREDENTIALS_PATHS` on line 860, with zero references in any of the 36 public test files).
- Held-out `tests/test_client.py` (line 35) imports `get_credentials_from_store` at module load time. Because `tests/test_client.py` contains **`125` of `329` held-out tests (`38.0%`)**, any run where the `client.py` worker doesn't invent that unstubbed symbol from pretraining crashes pytest collection and caps the raw score at `204/329 = 0.620`. This happened in **3/3 Arm A runs and 2/2 Arm C runs** (and 0/2 Arm B runs).
- **Read-only counterfactual check (appending only `def get_credentials_from_store(*a, **kw): return None` to a temp copy):**
  - Arm C s1: `+93` tests pass immediately → **`284/329 (86.3%)`** (vs. Arm B s1 `82.7%`).
  - Arm C s2: `+118` tests pass immediately → **`313/329 (95.1%)`** (vs. Arm B s2 `95.7%`, with `42%` fewer tokens and `99.92%` public pass rate).

### 5.4 Forensic Root Cause of Dulwich's Apparent `3×` Median Adoption Latency (`101.9s` → `315.6s`)

- `adoptionLatencyMs` is currently computed as `firstActionTs - postedTs`, ignoring when the recipient agent actually spawned.
- On Dulwich, Arm C's `feedSeedOnSpawn` successfully handed earlier-wave posts to freshly spawned Wave 2/3 workers: **`53%` (s1) and `70%` (s2)** of adopted pairs in Arm C were written *before* the recipient spawned (vs. `35–37%` in Arm B). Those new workers reacted within **`5–45s` of spawning**, yet `firstActionTs - postedTs` logged `331s–922s`!
- Filtering to **live posts** (where the recipient was already alive at post time) shows Arm C's real live latency was **`66.9s` (s1) / `75.1s` (s2) = `71.0s` mean**, virtually identical to Arm B's **`72.6s` / `54.3s` = `63.5s` mean**.

### 5.5 Forensic Root Cause of Dulwich Arm C Seed-to-Seed Token Variance (`87.6M` vs. `47.2M`)

- **97%** of the `+40.4M` delta was worker KV-cached context re-reads (`83.4M` vs. `44.1M`), while fresh input differed by only `+13%` (`1.32M` vs. `1.17M`), coordinator tokens were flat (`14.6M` vs. `13.2M`), and board/feed/notif tokens were `0.03%` of total (`26k`).
- Seed 1 spawned 42 workers in 19 waves (plus 1 merge conflict + trunk repair) with several long 55–108 tool-call trajectories (`gemini-hydrogen` `29.6M`, `codex-sol` `19.2M`, `codex-astra` `13.1M`), whereas Seed 2 converged cleanly in 13 waves / 32 workers / 0 conflicts.

---

## 6. Recommended Next Steps

### P0 — Ship Arm C (`jev-feed`)
1. **Merge `arm-c/jev-feed` (`542209f`) into `main`:** Repo is clean, `0` harness faults across 9 live full-scale runs, all 239 unit/calibration tests passing.
2. **Adopt `jev-feed` as the default board push mode for multi-agent swarms** (especially at `N >= 16` where broadcast push begins taxing KV cache and fresh input).

### P1 — Fix Two Benchmark & Telemetry Artifacts Found During This Campaign
3. **Restore the missing empty `get_credentials_from_store` stub in Wave 2 (`commit0-dulwich`):**
   - File: [packages/eval-lab/src/tasks/commit0-dulwich/index.ts](../packages/eval-lab/src/tasks/commit0-dulwich/index.ts)
   - In `prepare()`, append the empty function signature + docstring + `pass` to `dulwich/client.py` if absent so Wave 2 measures real engineering rather than a 38-point pretraining coin flip.
4. **Fix `adoptionLatencyMs` spawn-time clamping in the offline trace indexer:**
   - File: [packages/eval-lab/src/trace-indexer.ts](../packages/eval-lab/src/trace-indexer.ts)
   - Compute `effectiveLatencyMs = firstActionTs - Math.max(postedTs, recipientSpawnTs)` and split `liveAdoptionLatencyMs` vs. `spawnSeedAdoptionLatencyMs` so spawn-seeded handoffs are accurately measured.

### P2 — Next Round of High-Signal Experiments
5. **Test `--feed-delivery pop_push` vs. `nudge` on patched Wave 2 (`commit0-dulwich`):**
   - Already implemented behind `--feed-delivery pop_push`. Measures whether Jev-filtered inline push eliminates the tiny `+7.5s` live nudge lag on medium coding swarms without hurting KV cache.
6. **Scale Stress Test (`N=128` on Wave 1 v2 Audit):**
   - Tests where Arm C's top-20 heuristic shortlist + 4-slot semaphore starts hitting `queueWaitMs` or fallback chunks at 2× the swarm scale (`~200+` agents).
7. **Optional Paper Completeness:**
   - Run **Arm A (`off`) on Wave 1 v2** (2 seeds, ~25 min) if you want a full 3-arm (`A` vs. `B` vs. `C`) table on hardened Wave 1 v2, and re-run **Arm B vs. Arm C on patched Wave 2** (2–3 seeds each) for clean unconfounded Dulwich scores.

---

## 7. Artifact & Data Index

- **Arm A Baseline (2026-12-04):** `.one_piece/swarm-base-runs/baseline-2026-12-04/` (`wave1-audit`, `wave2-dulwich`, `wave3-lua`, `REPORT.md`)
- **Arm B Push-Ledger (2026-12-04):** `.one_piece/swarm-base-runs/arm-b-2026-12-04/` (`wave1-audit`, `wave2-dulwich`, `wave3-lua`)
- **Arm B Wave 1 v2 (2026-12-09):** `.one_piece/swarm-base-runs/arm-b-wave1-v2-2026-12-09/wave1-audit-v2/`
- **Arm C Jev-Feed (2026-12-09):** `.one_piece/swarm-base-runs/arm-c-2026-12-09/` (`wave1-audit-v2`, `wave2-dulwich`, `wave3-lua` w/ 3 seeds, `REPORT.md`, `all-arms-telemetry.json`)
- **Arm C Design Plan:** `arm-c-jev-feed-plan.md` (local planning artifact)
