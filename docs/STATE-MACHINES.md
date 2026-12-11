# One Piece State Machines & Lifecycle Inventory (v4)

State transitions across the harness are enforced through explicit discriminated unions and pure transition helpers in `packages/core/src/state-machines.ts`.

## Domain & Runtime State Machines

| Machine | States & Invariants | Owner |
| --- | --- | --- |
| **Run lifecycle** | `running -> closing -> done \| stopped \| failed`. Nomination records `(findingId, revision)` and closeout runs under `closeoutSignal` after `workAbort`. | `core/src/state-machines.ts`, `engine/src/os.ts`, `engine/src/closeout.ts` |
| **Budget clocks** | Dual `wall` and wait-excluded `active` clocks (`unbounded \| active \| paused \| expired \| disposed`). Active clock pauses during human pause and zero-active-turn provider waits. | `engine/src/budget-clock.ts` |
| **Agent & worker handle** | `AgentRecord`: `running -> done \| stopped \| failed`. Worker handle: `idle \| running_turn \| closed \| broken` with idempotent close and permit release. | `core/src/state-machines.ts`, `engine/src/os.ts` |
| **Provider quota & permits** | `healthy -> cooldown -> drained` persisted per driver; `SlotPermitState` tracks `free \| held \| parked` with idempotent release handles and condition-queue waiters. | `core/src/state-machines.ts`, `drivers/src/quota-router.ts` |
| **Findings & verification** | Append-only accepted findings: revising an accepted finding mints a new child finding (`buildsOn`). Frozen snapshots are captured asynchronously before executable verification or blind review. | `engine/src/trust.ts`, `engine/src/verification.ts` |
| **Swarm Reddit & Personal Feed** | Opening posts carry flair `kind`, atomic peer reactions (self-reactions rejected), and `outdated` retractions. `PersonalizedFeedQueue` orders edits/retractions vs reads with a monotonic logical sequence (`eventClock`) so same-ms retractions are never dropped. | `module-reddit/src/board.ts`, `module-reddit/src/feed.ts`, `module-reddit/src/dms.ts` |
| **Push delivery transport** | Shared 4-path KV-safe dispatcher: MCP piggyback, native steer, Claude `PostToolUse` drop-file + `.ack` reconciliation, and ACP post-`tool_result` checkpoint-resume gated by allowlist-only in-flight tool tracking. | `engine/src/push-transport.ts`, `engine/src/push-ledger.ts`, `engine/src/push-feed.ts` |
| **Run control plane** | External pause/resume, live/next-wave steer, Roofline bound overrides, and coalesce commands applied deterministically from SQLite `control_commands`. | `engine/src/control-plane.ts`, `dashboard/src/index.ts` |
| **Evolution families & archive** | `active -> pruned \| done`, tracking niche elites, crossover lineage, negative memory, and 2-tier Roofline clamping. | `engine/src/evolution-archive.ts`, `engine/src/topologies/evolution.ts` |
| **Sandbox & scheduler jobs** | Seatbelt/process supervision (`admitting \| executing \| stopping \| closed`) with process-tree cleanup; scheduler jobs enforce admission, fencing tokens, and output verification. | `core/src/sandbox.ts`, `drivers/src/supervisor.ts`, `scheduler/src/index.ts` |

## Verification

- `npm run typecheck`: TypeScript strict check across all `packages/` plus `tsc --checkJs --strict` on `packages/dashboard/web/app.js`.
- `npm test`: Full Vitest suite covering state-machine fuzzing, drivers, push-ledger/push-feed, topologies, dashboard, and eval-lab.
