# One Piece architecture

[One Piece](../README.md) · [State machines](STATE-MACHINES.md) · [Code reviewed at `320c64a`](https://github.com/GoyalIshaan/one_piece/tree/320c64ad870993a6dfea4f6c909d7ae3b8b2591b)

One Piece is a modular swarm RLM harness. A **topology** decides how to divide and combine work. **SwarmOS** runs that policy, gives agents tools and workspaces, and tracks the resources they share. A **driver** connects an agent to a model or CLI.

The recursive unit can be a whole team. For example, a planner fixing a parser can ask a nested team to isolate a grammar ambiguity while another worker writes regression tests. The nested team can choose a candidate for its parent. The root run still decides what to deliver.

## Runtime map

![The CLI or Eval Lab constructs SwarmOS. It invokes a topology, leases drivers, registers tools on the MCP server and records state in SQLite. The dashboard uses the same store.](diagrams/runtime.svg)

Arrows show calls or data exchange. The diagram follows a typical tool-using run. The dashboard, executable checks, and model reviews are optional.

1. **Construct the run.** The [CLI](../packages/cli/src/index.ts) resolves the workspace, goal, driver pool, topology, budgets, and optional verification module. [Eval Lab’s swarm adapter](../packages/eval-lab/src/adapters/v2.ts) supplies benchmark-specific inputs to the same runtime.
2. **Start the policy.** [`SwarmOS.execute`](../packages/engine/src/os.ts) calls `plugin.run` with the runtime API and separate cancellation signals for ordinary work and closeout. The [plugin contract](../packages/core/src/topology.ts) keeps team strategy separate from driver implementation.
3. **Start an agent.** The [quota router](../packages/drivers/src/quota-router.ts) acquires a driver for the requested role. The runtime uses the supplied workspace or creates a [Git worktree](../packages/core/src/worktree.ts) from the requested base. A worktree separates file edits. Process restrictions depend on the [sandbox](../packages/core/src/sandbox.ts) and driver.
4. **Run turns.** The runtime registers the agent’s [scoped tools](../packages/engine/src/os-tools.ts) with the [Model Context Protocol server](../packages/mcp-bus/src/server.ts) on `127.0.0.1`. The driver runs the model turn. Tools can expose files, tasks, board posts, delegation, and findings according to role and configuration.
5. **Finish.** When the topology returns or fails, the runtime closes remaining workers. The [closeout controller](../packages/engine/src/closeout.ts) waits for pending reviews, resolves the nomination, and writes the report. The runtime saves final accounting and emits `run.finished`.

## Delegation and shared limits

The [registry](../packages/engine/src/topologies/index.ts) defines eight topologies. Use `single` for a one-worker baseline. The six team policies are `hierarchy`, `pull-refinery`, `elastic-phase`, `substrate-peers`, `evolution`, and [`recursive-planners`](../packages/engine/src/topologies/recursive-planners.ts). [`adaptive`](../packages/engine/src/topologies/adaptive.ts) selects a delegate policy and can switch strategies during a run.

| Operation | Scope |
| --- | --- |
| `spawn_agents` | An authorized parent launches individual agents. In `recursive-planners`, planners can delegate again and workers are leaves. |
| `spawn_topology` | An authorized parent launches a nested policy with a subgoal. `runSubTopology` scopes its nomination to the parent and shares the root budget and concurrency limits. |
| Root nomination | Selects a finding revision for the run. A child’s local choice does not overwrite it. |

A standalone team policy normally recurses into itself. An explicit allowlist can change the choices. Under an adaptive root, nested calls go through `adaptive` again. The runtime excludes `single` from nested topology choices.

### What counts against the budget?

- **Concurrency.** The CLI defaults to `physics` mode, which uses the [host resource governor](../packages/drivers/src/physics-governor.ts). Fixed concurrency is also available. A new team still requests capacity through the shared router.
- **Time.** A human pause stops both [budget clocks](../packages/engine/src/budget-clock.ts). The active clock also pauses when at least one provider wait is pending and no unparked turn is active. If another worker is still working, the clock keeps running.
- **Usage.** A driver may report tokens only at the end of a turn. The runtime records the full charge, so observed usage can exceed the configured limit. At cutoff, ordinary work can stop while authorized integration and verification continue under a separate closeout signal.

## From edits to a deliverable

**Integration** changes files. **Verification** evaluates a candidate. **Nomination** chooses a revision. These operations happen at different points in the run.

A topology can call the [integration pipeline](../packages/engine/src/integration.ts) to assemble branches on the run’s trunk, handle conflicts, and attempt repairs. For example, the parser fix and regression tests can be combined and checked together. Final closeout does not merge every worker branch.

A **finding** records a candidate and its submission history. The [trust layer](../packages/engine/src/trust.ts) attempts to freeze the workspace for each revision and records its SHA-256 digest or a capture error. Revising an accepted finding creates a child linked by `buildsOn`. A configured [executable verifier](../packages/engine/src/verification.ts) can check the snapshot, and review agents can assess it independently.

> **Does “accepted” mean tests passed?** A run can accept a finding without an executable verifier. Inspect the revision’s snapshot, check receipts, and review records before claiming a test suite passed.

### How closeout selects a revision

![After pending checks settle, closeout keeps a root nomination, otherwise selects an eligible accepted finding, then tries a partial fallback, otherwise writes a report without a nomination.](diagrams/closeout.svg)

The [selection order](../packages/engine/src/closeout.ts) and [eligibility rules](../packages/engine/src/trust.ts) below describe the linked revision.

1. **Existing nomination.** Closeout retains the root choice. At this revision, `SwarmOS.nominate` checks that the finding belongs to the run but does not require an accepted verdict or confirm the requested revision exists.
2. **Automatic selection.** Consider accepted findings with submissions. With a verifier installed, the latest submission must have either no recorded checks or a passing suite check. Rank by `score ?? confidence ?? 0`. Earlier creation time breaks ties.
3. **Partial fallback.** If no accepted candidate qualifies, a configured verifier allows a fallback. The latest submission needs a snapshot path, digest, and a non-error suite result. The score must be finite and positive. The highest score wins, and the nomination event carries `partialFallback: true`. The verdict stays unchanged.
4. **No candidate.** Closeout writes the report without a nomination.

### What the benchmark measures

[Eval Lab](../packages/eval-lab/src/scorecard.ts) grades the nominated artifact for `deliveredScore`. If the artifact is missing, the grade fails and uses the task’s incumbent score or zero. It also grades saved candidates separately to compute `bestOfflineScore`.

For example, if the team delivers a patch scoring 0.72 and an archived patch scores 0.91, the delivered score remains **0.72**. The gap tells you to investigate how the team chose its answer.

## Where to look during a run

| Question | Evidence |
| --- | --- |
| What happened, and in what order? | The [event bus](../packages/core/src/events.ts) appends events to the [store](../packages/store/src/index.ts). The CLI defaults to `.one_piece/one_piece.db` for SQLite records and events. |
| Did a steering request take effect? | The [dashboard](../packages/dashboard/src/index.ts) and CLI write `control_commands`. The [control plane](../packages/engine/src/control-plane.ts) polls them. Both accepted and rejected commands emit `run.control_applied`. Check `rejectedReason` on the command record. |
| Which files were reviewed? | Inspect `.one_piece/runs/<runId>/submissions/<findingId>/<revision>/` and compare the recorded digest with the nomination. |
| What did the run choose? | Read `.one_piece/runs/<runId>/report.md` alongside `finding.verdict` and `run.nominated`. |

## Where to extend the harness

| Change | Start here |
| --- | --- |
| Add a team strategy | Implement a [topology plugin](../packages/core/src/topology.ts) and register it in the [topology factory](../packages/engine/src/topologies/index.ts). |
| Connect a model or CLI | Follow the [driver contract](../packages/core/src/driver.ts), [factory](../packages/drivers/src/index.ts), and [presets](../packages/drivers/src/presets.ts). |
| Change what agents see | Inspect the [board](../packages/module-reddit/src/board.ts), [inbox router](../packages/engine/src/inbox-router.ts), and [delivery experiment](experiments/communication/README.md). |
| Evaluate a new task | Define the [task and grading contract](../packages/eval-lab/src/contracts.ts) and follow a [task implementation](../packages/eval-lab/src/tasks). |
