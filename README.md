# One Piece

One Piece is a TypeScript harness for running and studying teams of AI agents. Give it a goal and a Git repository. Agents can split the work, run experiments in separate worktrees, share discoveries, and combine changes into a single deliverable.

The research question is **when does a team produce a better result than one strong agent with the same resources?** One Piece lets you change how the team works, inspect the run, and grade the result it actually delivered.

[Quick start](#quick-start) · [Research questions](#six-decisions-in-a-swarm) · [Results](#what-we-learned-about-communication) · [Architecture](docs/ARCHITECTURE.md) · [MIT license](LICENSE)

## Quick start

Use Git and Node.js 22.19 or newer on macOS or Linux. CI runs on Node 24.

```bash
git clone https://github.com/GoyalIshaan/one_piece.git
cd one_piece
npm ci
npm run build:pi
npm run one-piece -- run "Check the simulation" --drivers sim --topology single --wall-seconds 30
```

The simulator needs no API keys. Look for `status=done`, a nominated deliverable, and a report under `.one_piece/runs/<runId>/report.md`. This checks the runtime end to end with a scripted response.

For a real run, install and authenticate the selected CLIs first. Run from the One Piece checkout and point `--project` at a Git repository you want the agents to work on. Live runs can execute commands and consume provider credits.

```bash
npm run one-piece -- doctor
npm run one-piece -- run "Reproduce the parser bug, fix it, and add a regression test" \
  --project /path/to/repo --drivers codex,claude-cli \
  --topology recursive-planners --board-push-mode off \
  --budget-tokens 200000 --wall-seconds 600 --dashboard
```

Open the dashboard URL printed at startup. To try personalized routing, set `TYPESAFE_API_KEY` or `JEV_API_KEY` and change the board mode to `jev-feed`.

## How a run works

A **driver** connects the runtime to a model or CLI. A **topology** determines how agents organize their work. With `single`, one worker handles the goal. With `recursive-planners`, planners can delegate subproblems to agents that can delegate in turn. The [topology registry](packages/engine/src/topologies/index.ts) lists all eight options.

Agents share observations on a **board**. A **finding** is a versioned candidate the runtime can evaluate. **Nomination** selects the revision to deliver. The distinction matters when a team finds a good solution and later ships a worse one.

## Six decisions in a swarm

Consider a team trying to speed up an inference engine while preserving numerical accuracy.

| Axis | Decision | Example |
| --- | --- | --- |
| Decomposition | What work needs to happen? | Split by kernel, or investigate memory traffic and arithmetic separately. |
| Coordination | Who owns each change and handoff? | Assign one owner to the tensor layout shared by two kernels. |
| Information | Who needs which evidence, and when? | Send a profiler trace to workers whose assumptions it contradicts. |
| Search and adaptation | Where should the next unit of effort go? | Decide whether to tune the fastest kernel or explore a different algorithm. |
| Integration | Which contributions work together? | Benchmark a fused kernel and a layout change separately and together. |
| Verification | What evidence justifies shipping? | Check numerical error and repeat timings on held-out shapes. |

We aim for the strongest verified result at every budget. For each change, name the decision it affects, the property it should improve, and the experiment that could disprove the claim. Compare against a strong single agent and alternative teams using the same models, tools, fixtures, deadlines, and resource limits. Count planning, routing, and review costs.

## What we learned about communication

If one agent discovers a failing test, should everyone hear about it? We compared three ways of distributing board posts with `recursive-planners`.

| Board mode | How agents receive updates |
| --- | --- |
| A · `off` | Agents consult the board on demand. Automatic pushes are off. |
| B · [`push-ledger`](packages/engine/src/push-ledger.ts) | Each agent receives summaries of unread posts it can see. |
| C · [`jev-feed`](packages/engine/src/push-feed.ts) | A classifier scores relevance for individual agents. Agents call `board_feed()` to consume queued posts. Urgent items can arrive directly. |

**On the CPython documentation audit, personalized delivery used 63% fewer agent communication tokens than broadcast.** All four runs found all 22 contradictions with zero false positives. On Lua, the personalized feed used more communication tokens and had a higher mean test score.

| Task | Mode | Runs | Mean delivered score | Mean communication tokens | Mean total agent tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| CPython audit v2 | Broadcast | 2 | 1.000 F1 | 271,277 | 68.3M |
| CPython audit v2 | Personalized | 2 | 1.000 F1 | 99,401 | 46.0M |
| Lua interpreter | On demand | 3 | 0.935 | 16,573 | 29.7M |
| Lua interpreter | Broadcast | 2 | 0.898 | 11,892 | 14.3M |
| Lua interpreter | Personalized | 3 | 0.953 | 17,050 | 24.8M |

**How to read the numbers.** F1 combines precision and recall. Lua scores are fractions of tests passed. Two of three personalized runs cleared the 0.95 Lua threshold, compared with zero of two broadcast runs and one of three on-demand runs. Communication tokens include board writes, board and feed reads, and injected notifications. The separate classifier processed another 611k input tokens per audit run on average.

**Limits.** These runs had no token cap. Team sizes varied, direct-message settings differed in some baseline runs, and the on-demand audit used an earlier fixture, so we omit it here. The audit averaged 124 agents with broadcast and 89.5 with personalization. These observations cannot isolate the effect of routing or establish a scaling law.

**Dulwich exposed a grading problem.** Broadcast averaged 0.892 and personalization 0.587 on the raw held-out score. A missing function prevented 125 of 329 tests from loading in both personalized runs. Adding a stub in a diagnostic copy raised their mean to 0.907. The original deliveries still scored 0.587.

[December 9 experiment report and per-run data](https://github.com/GoyalIshaan/one_piece/blob/1d9a7a1a242115986143d73613dae19cf78d1dec/docs/SWARM-BOARD-COMMUNICATION-EXPERIMENTS-2026-12-09.md)

A subsequent single-seed check of the personalized feed scored 1.000 on the audit, 0.866 on Dulwich, and 0.967 on Lua. The latter two runs recorded provider errors. We keep these checks separate from the comparison above.

**Next experiment.** Give a rules-based router and Jev the same candidate recipients and message budget. Randomize delivery of eligible posts and measure duplicate work, time to a verified solution, and delivered quality. A read receipt alone cannot tell us whether a discovery helped.

## Operating a run

Use `npm run one-piece -- <command>` with the same `--project` directory as the run.

| Command | Purpose |
| --- | --- |
| `runs` · `status <runId>` | Find a run and inspect its progress and current candidate. |
| `steer <runId> "message"` | Send guidance. Add `--agent <id>` to target one agent. |
| `pause <runId>` · `resume <runId>` | Suspend or continue a research run. |
| `bound <runId>` | Update the estimated performance ceiling or bottleneck. |
| `coalesce <runId>` | Ask the team to finish and deliver its best verified work. |
| `dashboard` | Open the local telemetry server. The default port is 4747. |

## Development

Start with the [architecture](docs/ARCHITECTURE.md) and [runtime state machines](docs/STATE-MACHINES.md). The [engine](packages/engine) orchestrates agents through [drivers](packages/drivers) and the [MCP bus](packages/mcp-bus). The [board](packages/module-reddit) handles communication. The [SQLite store](packages/store) records events for the [dashboard](packages/dashboard) and [evaluation tools](packages/eval-lab).

```bash
npm run typecheck
npm test
npm run verify:harness
```

For live benchmarks, review the [campaign configuration](tools/swarm-base-run.config.json) and [runner](tools/swarm-base-campaign.mjs) before starting. The campaign can use multiple paid providers and run without a token cap.

```bash
node tools/setup-swarm-evals.mjs
node tools/swarm-base-campaign.mjs --wave audit --board-push-mode jev-feed --dms-schedule none
```
