# One Piece overnight harness and Terminal-Bench pilot

December 1, 2026 · America/Chicago

## Final results

The pilot finished at **6:43 a.m. Central** with **36/36 scorecards**. The original launcher produced 32. Recovery produced the four missing cells after the Grok pipe fix. All 36 task/seed/arm keys are unique, and all 12 triplets match on the fixture and grader fingerprints.

| Task | Solo | Silent best-of-four | Adaptive |
| --- | ---: | ---: | ---: |
| `interleaved-vigenere` | 1/3 | 3/3 | 3/3 |
| `wal-recovery-ordering` | 0/3 | 0/3 | 0/3 |
| `batched-eval-parity` | 0/3 | 3/3 | 0/3 |
| `session-window-debug` | 0/3 | 1/3 | 1/3 |
| **Strict delivered passes** | **1/12** | **7/12** | **4/12** |

Silent best-of-four had the most delivered passes in this wall-clock pilot. Its batched-evaluation wins all exceeded the configured token cap. Across the pilot, five cells exceeded that cap and 35 had at least one model turn with missing token usage. No complete triplet has complete usage telemetry. The pass counts also reflect different realized model assignments.

Adaptive found a sealed passing candidate and nominated a failing candidate twice. The delivered scores were 0.8814 on WAL seed 1 and 0.54 on batched evaluation seed 2. Both adapters' online file-change checks gave the accepted candidates the same score. The public-sample fix addressed the reproduced Vigenère miss. The other tasks still need public checks that distinguish competing candidates without exposing the sealed grader.

The original process crash is recorded separately from the scorecards. None of the 36 completed scorecards reports a cell-level harness fault. See the [pilot summary](../.one_piece/rsi18d-terminal-pilot-2026-12-01/pilot-results.md) and [per-cell CSV](../.one_piece/rsi18d-terminal-pilot-2026-12-01/pilot-cells.csv).

## Scope and code changes

Work started on local branch `rsi-loop` at `186512d`. The saved RSI-18c campaign had 14 scorecards and zero recorded harness faults. Its four Terminal-Bench tasks had two adaptive passes and zero solo passes at one seed per task. Earlier quota-related crashes, a lost passing candidate, and token overshoot needed separate checks.

| Behavior | Change and evidence |
| --- | --- |
| Terminal-Bench candidate selection | The online verifier for `interleaved-vigenere` measures exact output agreement on the benchmark's public sample and a shorter prefix of that same sample. The check runs offline in the task environment with the submitted file mounted read-only. The sealed evaluator still determines delivered pass. |
| Concurrent token accounting | When a reported turn charge reaches the run cap, the OS cancels outstanding work, refuses subsequent turns, and leaves deterministic closeout available. The regression verifies that late charges from canceled work are kept. Subscription CLI providers report usage at turn completion, so a turn already started can put actual usage above the configured cap. |
| Quota and independent seats | Read-only failover replays the original prompt. Writable failover retains work and a handoff note. Concurrent best-of-four seats share provider capacity and quota cooldowns, with each run writing quota events into its own trace. Seat and campaign paths are denied to other workers in the macOS sandbox. |
| Grok launchers | `grok-acp:grok-4.7` selects ACP via the Grok CLI executable. `grok-cli:grok-4.7` selects headless CLI. Read-only headless turns previously combined incompatible plan arguments. These now launch in plan permission mode, while writable sessions keep plan mode disabled. The headless launcher disables built-in web search. |
| Reproducibility | Campaign receipts include hashes for the fixture and grader that incorporate the local environment and verifier image IDs. The grader fingerprint also covers the upstream test files. |

## Frozen-candidate replay

The historical `interleaved-vigenere` run explicitly nominated the second candidate below. The old online check gave both candidates the same score. The new public-only check ranks the first candidate higher, and the sealed Docker evaluator independently reproduces the historical pass and miss.

| Frozen candidate | Old online score | New public score | Public sample / prefix matches | Sealed grade |
| --- | ---: | ---: | --- | --- |
| `fnd-mwzwu3nz-11-a2c5` | 0.25 | **1.0000** | 3081/3081 · 2310/2310 | **Pass**, 6/6 |
| `fnd-mwzwu3wd-12-d42f` | 0.25 | 0.8441 | 3081/3081 · 509/2310 | Fail, 5/6 · local partial score 0.75 |

The replay verifies the ranking on this saved pair. The two saved RSI-18c positive controls also reproduced their sealed passes on the exact nominated revisions.

| Positive control | Frozen revision | Artifact SHA-256 prefix | Sealed grade |
| --- | --- | --- | --- |
| `wal-recovery-ordering` | `fnd-mwzvlm3i-16-b214` rev 1 | `d06bbb76ed15` | **Pass**, 97/97 |
| `batched-eval-parity` | `fnd-mwzxdpox-17-ded1` rev 1 | `3a6004e94cb2` | **Pass**, 5/5 |

## Verification and launch

- Typecheck, the targeted 35-test suite, and the full 162-test suite passed. The tests cover budget cancellation, late charges, both quota failover modes, and concurrent quota tracing. The full suite overlapped the first pilot cell's startup.
- Authenticated Grok ACP, Grok headless (read-only and writable), and Gemini ACP smoke turns returned the expected answer on the pinned models and reported token usage. Grok Build version was `1.0.92`. The pilot uses Grok ACP and Gemini ACP.
- The 36-cell pilot launched at approximately 1:38 a.m. Central. It uses four pinned Terminal-Bench `@latest` tasks, three repeats, and solo, silent best-of-four, and adaptive arms. All cells use the same configured 420-second wall budget and 1.6M aggregate token cap. The four silent seats each get a quarter of the aggregate token cap and may run concurrently. The common provider pool is `grok-acp:grok-4.7,gemini:gemini-4-neon-low`. The Field Guide is disabled throughout. Provider assignments and usage are recorded per run.

```sh
caffeinate -i node tools/rsi-terminal-pilot.mjs --out .one_piece/rsi18d-terminal-pilot-2026-12-01
```

The output directory holds the exact per-task argument vectors in `pilot.json`, the harness patch, raw logs, and per-task scorecards. `status.json` records each task's terminal exit and scorecard count as it settles.

## Pilot results

The first task, `interleaved-vigenere`, completed all nine cells at 2:45 a.m. Central. Adaptive and silent best-of-four each delivered **3/3** sealed passes. Solo delivered **1/3**. All three seed triplets had matching fixture and grader fingerprints, and no cell recorded a harness fault. The multi-agent arms tied on delivered passes and had zero nomination loss. Both multi-agent arms used Gemini and Grok. The passing solo run used Gemini, and the two solo misses used Grok and reached the wall deadline. These runs leave model assignment and topology effects entangled.

The [pilot results](../.one_piece/rsi18d-terminal-pilot-2026-12-01/pilot-results.md) update as scorecards settle. They include all attempts and a separate view of complete matched triplets that stayed within the cap on recorded usage.

Both interrupted solo Grok traces contain tool calls and no final token counts. Those scorecards show zero reported tokens. The summary excludes them from the token median and counts their strict pass outcomes. All six multi-agent cells also have at least one turn with missing usage. None of the three completed triplets can support a complete token-cost comparison.

On `wal-recovery-ordering`, seed 1, adaptive produced a sealed passing candidate and nominated another candidate that passed 95/97 checks. Both had received the same 0.25 online score from the WAL adapter's file-change check. Nomination loss was 0.119. An independent [public-contract replay](../.one_piece/rsi18d-terminal-pilot-2026-12-01/wal-public-replay.py) exercised recovery ordering, deep detachment, and a gated two-writer schedule. Both frozen candidates passed those probes. This reproduces the limits of the public verifier on a second task and leaves the precise cause of the two sealed failures unverified.

WAL finished all nine cells at 4:07 a.m. Central. Each arm delivered **0/3** sealed passes. Silent best-of-four delivered 95/97 checks on each repeat. Adaptive delivered 95/97, 95/97, and 96/97. All three solo runs used Grok, reached the wall deadline without a nomination, and lacked final token counts. The built-in campaign report's token differences use those zero-valued fields. Use the trace-audited pilot summary for token comparisons.

On `batched-eval-parity`, seed 1, silent best-of-four delivered a sealed 5/5 pass. Two Gemini seats each reported more than 1.3M tokens at the end of their single turn, compared with 400k configured per seat. The arm recorded 2,831,451 tokens against 1.6M configured and exceeded the cap even before accounting for the two interrupted Grok turns with missing usage. This is a delivered pass in the wall-clock experiment and is excluded from the recorded-budget comparison. The current cancellation guard can act once a provider reports usage. A hard token budget for this design would need a provider-side limit or usage updates during the turn.

### Grok transport failure and recovery

At 4:59 a.m. Central, the batched evaluation campaign exited with an unhandled `EPIPE` in Grok ACP's JSON-RPC write path. Five of its nine scorecards had settled. This is a campaign-level harness fault and is visible in the original log and exit status. The original launcher continued into the last benchmark task.

The Grok ACP driver now catches subprocess and stdin failures, settles pending RPCs, and rejects future writes on the closed transport. The regression closes the provider's stdin while a prompt is pending, then attempts cancellation and checks that the prompt returns a driver failure without killing the host process. Typecheck and all 16 driver tests passed after the fix.

The original launcher settled at 6:04 a.m. Central with 32 scorecards. `session-window-debug` finished 9/9 cells. Adaptive and silent best-of-four each delivered 1/3 passes on different seeds, and solo delivered 0/3.

The full revised suite then passed **163 tests**. Recovery ran adaptive for batched evaluation seed 2 and all three arms for seed 3 with the same benchmark revision, model pool, and configured budgets. Both recovery commands exited 0. The seed 2 adaptive run started in a fresh process, so its arm position and router history differ from the two original seed 2 runs. It is the only triplet that spans the transport fix.

The audit also found that the original scorecard writer recorded the working-tree fingerprint at grading time. Eight `session-window-debug` cards therefore reflect the subsequent source edit, even though their launcher had already loaded the original Grok code. The raw scorecards are preserved. The combined CSV records both fingerprints and uses the launch protocol to identify the running build. Future scorecards now inherit the campaign's launch fingerprint. Typecheck and all **164 tests** passed on the final working tree, including the launch-fingerprint regression.
