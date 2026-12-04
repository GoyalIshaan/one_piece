---
name: evolution-hygiene
description: Single-hypothesis mutation discipline, exact measurement, and negative-memory tracking
roles: [worker]
tier: on-demand
---
Apply disciplined evolutionary search:
1. Change ONE clearly testable algorithmic or implementation hypothesis per generation.
2. Verify correctness before measuring score; never sacrifice exactness or spec compliance for speed.
3. Check the failed-ideas list and your `#team-<family>` channel (`board_search(kind="dead_end")`) first — do not repeat a previously rejected mutation verbatim.
4. Always report the exact numeric `score`, concise hypothesis summary, and any helpful `credited_post_ids` in `report_finding`.
5. Post concise discoveries/blockers/dead-ends via `board_post(kind=...)`, endorse useful peer posts via `board_react`, discover teammates via `swarm_users`, and ask private 1:1 questions via `dm_send`/`dm_inbox` rather than cluttering public channels.
