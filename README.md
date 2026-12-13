# One Piece

One Piece is a **modular swarm RLM harness** for software engineering, systems optimization, and research.

RLM stands for *recursive language model*. In One Piece, an agent can hand a subproblem to another agent that can itself plan, delegate, and verify work. The team can explore alternatives in separate Git worktrees and combine the strongest changes into one deliverable.

You can swap model drivers, team structures, and evaluation tasks independently. That makes it possible to ask **when does a swarm outperform one strong agent with the same resources?**

**[Try it without API keys](#quick-start)** · [Research axes](#six-decisions-in-a-swarm) · [Contribute](#contribute-to-one-piece) · [Architecture](docs/ARCHITECTURE.md) · [MIT license](LICENSE)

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
  --topology recursive-planners \
  --budget-tokens 200000 --wall-seconds 600 --dashboard
```

Open the dashboard URL printed at startup.

## How a run works

A **driver** connects the runtime to a model or CLI. A **topology** determines how agents organize their work. With `single`, one worker handles the goal. With `recursive-planners`, planners can delegate subproblems to agents that can delegate in turn. The [topology registry](packages/engine/src/topologies/index.ts) lists all eight options.

A **finding** is a versioned candidate the runtime can evaluate. **Nomination** selects the revision to deliver. The distinction matters when a team finds a good solution and later ships a worse one.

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

We’ve been experimenting across these axes, from how planners divide a task to how the team chooses a final answer. We document individual experiments with their methods, results, and limitations.

[Information axis · Which agents need to see a discovery?](docs/experiments/communication/README.md)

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

## Contribute to One Piece

Try One Piece on a problem you know well. Run it with `single` and `recursive-planners` under the same limits. Where did the team help? Where did it waste effort? [Open an issue](https://github.com/GoyalIshaan/one_piece/issues/new) with the task, settings, and what you observed. A reproducible failure is especially useful.

Pull requests are welcome. Add a [driver](packages/drivers), build a [topology](packages/engine/src/topologies), or contribute an [evaluation task](packages/eval-lab) that catches a failure the current tests miss. For a new strategy, tell us which axis it changes and how you tested it.

Start with the [architecture](docs/ARCHITECTURE.md) and [runtime state machines](docs/STATE-MACHINES.md). The [engine](packages/engine) orchestrates agents through [drivers](packages/drivers) and the [MCP bus](packages/mcp-bus). The [SQLite store](packages/store) records events for the [dashboard](packages/dashboard) and [evaluation tools](packages/eval-lab).

```bash
npm run typecheck
npm test
npm run verify:harness
```
