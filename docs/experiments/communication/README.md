# Swarm communication experiments

[One Piece](../../../README.md) · Information axis · [Ishaan’s blog](https://www.ishaangoyal.com/blogs)

If one agent discovers a failing test, should everyone hear about it? We compared three ways of distributing board posts with `recursive-planners`.

| Board mode | How agents receive updates |
| --- | --- |
| A · `off` | Agents consult the board on demand. Automatic pushes are off. |
| B · [`push-ledger`](../../../packages/engine/src/push-ledger.ts) | Each agent receives summaries of unread posts it can see. |
| C · [`jev-feed`](../../../packages/engine/src/push-feed.ts) | A classifier scores relevance for individual agents. Agents call `board_feed()` to consume queued posts. Urgent items can arrive directly. |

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

## Try the feed

Follow the [quick start](../../../README.md#quick-start) and authenticate your drivers. For personalized routing, set `TYPESAFE_API_KEY` or `JEV_API_KEY` and pass `--board-push-mode jev-feed`. Use `off` for on-demand access or `push-ledger` for broadcast.

For live benchmarks, review the [campaign configuration](../../../tools/swarm-base-run.config.json) and [runner](../../../tools/swarm-base-campaign.mjs) before starting. The campaign can use multiple paid providers and run without a token cap.

```bash
node tools/setup-swarm-evals.mjs
node tools/swarm-base-campaign.mjs --wave audit --board-push-mode jev-feed --dms-schedule none
```
