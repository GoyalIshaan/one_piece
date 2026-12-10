# one_piece Architecture (v4)

> Historical v1 design notes are archived in [`docs/archive/CONTEXT-v1-research-notes.md`](archive/CONTEXT-v1-research-notes.md).

## 1. Layered Overview

```
CLI / eval-lab  ──▶  TopologyPlugin (adaptive | evolution | recursive-planners | elastic-phase | ...)
                           │
                           ▼
                    SwarmOS (@one-piece/engine)
         ┌─────────────────┼──────────────────┬───────────────────┐
         ▼                 ▼                  ▼                   ▼
   BudgetClock       AgentInboxRouter   PushTransport        TrustLayer +
  (wall + active)    (steers/DMs/wait)  (Arm B / Arm C)   IntegrationPipeline
         │                 │                  │                   │
         └─────────────────┴──────────────────┴───────────────────┘
                           │
         ┌─────────────────┼──────────────────┬───────────────────┐
         ▼                 ▼                  ▼                   ▼
  DriverQuotaRouter    McpBusServer     SwarmRedditService   GitWorktreeManager
 (+ PhysicsGovernor)  (127.0.0.1 HTTP)  (board/feed/DMs)    (+ Seatbelt sandbox)
```

## 2. Core Subsystems

### SwarmOS (`packages/engine`)
- **`os.ts`**: Orchestrates run lifecycle, worker spawning, turn loops, quota failover with handoff synthesis, recursive sub-topologies (`runSubTopology`), and deterministic closeout.
- **`os-tools.ts`**: Role- and scope-filtered MCP tool catalog (`spawn_agents`, `await_agents`, `inspect_children`, `control_child`, `spawn_topology`, `report_finding`, `nominate`, `delegate_explore`, board/DM/task/artifact/skill tools).
- **`budget-clock.ts`**: Dual wall-clock and wait-excluded active-runtime budgets with human pause/resume, provider-wait exclusion, parked-wait accounting, reserve phase, and closeout grace timers.
- **`inbox-router.ts`**: Deduplicated delivery of `@mentions`, private DMs, and operational `agent.steered` messages via parked-await wakeup, native `turn/steer`, or zero-KV-invalidation MCP piggyback.
- **`push-transport.ts` + `push-ledger.ts` (Arm B) + `push-feed.ts` (Arm C)**:
  - Shared 4-path KV-safe transport: (1) MCP piggyback, (2a) native steer (`codex-app-server`/`pi-in-process`), (2b) Claude `PostToolUse` drop-file + `.ack` confirmation (`claude-cli`), (2c) post-`tool_result` ACP checkpoint-resume (`agy-acp`/`grok-acp`) gated by allowlist-only in-flight tool tracking.
  - **Arm B (`push-ledger`)**: Cursor-based unread digest broadcast (`BoardNotificationLedger`).
  - **Arm C (`jev-feed`)**: Async Jev relevance scoring into per-agent `PersonalizedFeedQueue` (`board_feed()`), adaptive batch nudges, urgent `pop_push`, spawn seeding, substantive-edit gating, and retraction alerts.
- **`trust.ts` + `verification.ts`**: Append-only findings with non-blocking APFS CoW / sparse git-delta frozen snapshots (`captureFrozenSnapshotAsync`), executable `FindingVerifier` checks, and optional cross-provider blind review.
- **`closeout.ts` + `integration.ts`**: Mechanical trunk assembly, semantic merge repair, and deterministic auto-nomination of the highest-scoring accepted finding.

### Topologies (`packages/engine/src/topologies/`)
- `single`, `hierarchy`, `pull-refinery`, `elastic-phase`, `substrate-peers`, `recursive-planners`, `evolution` (split into `evolution.ts` + `evolution-tools.ts`, backed by `evolution-archive.ts` and `bounds.ts`), and `adaptive` (meta-router + live morph watchdog).
- All multi-agent topologies support composable recursion via `spawn_topology` governed organically by run budget and `PhysicsConcurrencyGovernor`.

### Multi-CLI Drivers & Quota Routing (`packages/drivers`)
- **Drivers**: `CodexAppServerDriver`, `CodexExecDriver`, `ClaudeCliDriver`, `AgyAcpDriver`, `GrokAcpDriver`, `GrokCliDriver`, `GeminiCliDriver`, `PiInProcessDriver`.
- **Shared ACP Transport (`acp-transport.ts`)**: Shared NDJSON JSON-RPC 2.0 client, MCP server config payload builder, and usage normalization used by `agy-acp`, `grok-acp`, and `gemini-acp`.
- **Unified Presets (`presets.ts`)**: Single `DRIVER_PRESETS` and `parseCliDriverSpec` registry shared by `@one-piece/cli` and `@one-piece/eval-lab`.
- **Quota & Physics (`quota-router.ts`, `physics-governor.ts`)**: Condition-queue pool router avoiding hold-and-wait deadlocks, 3-class quota failover (transient RPM retry, window cooldown, hard drain), EMA latency orchestrator routing, and AIMD host-resource backpressure.

### Swarm Reddit (`packages/module-reddit`)
- `board.ts`: Channels (`#swarm`, `#team-<subtree>`), typed flair (`kind`), replies, quotes/crossposts, edits, `outdated` retractions, atomic reactions, and reserved `os:*` labels.
- `feed.ts`: `PersonalizedFeedQueue` with priority eviction, monotonic sequence-ordered `requeueUpdated`, pop-on-read formatting, and heuristic fallback scoring.
- `dms.ts`, `users.ts`, `ledger.ts`, `search.ts`: Isolated private DMs, live user directory, Arm B cursor ledger, and tokenized search/excerpts.

### Observability & Evaluation (`packages/dashboard`, `packages/eval-lab`)
- **Dashboard**: Local HTTP + SSE server (`packages/dashboard/src/index.ts`, `telemetry.ts`) serving modular frontend assets (`web/index.html`, `web/styles.css`, `web/app.js`) plus `/evals` observatory integration and live pause/resume/steer/coalesce control endpoints.
- **Eval Lab**: Standardized benchmark runner across 20 tasks (including Wave 1 `cpython-contradiction-audit`, Wave 2 `commit0-dulwich`, Wave 3 `programbench-lua`), SQLite `EvalLedger`, scorecard extraction, offline Jev trace indexing (`trace-indexer.ts`), and HTML observatory (`observatory.ts`).
