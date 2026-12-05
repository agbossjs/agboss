---
section: Added
issue: 871
---

**`eval.judge-changed`: a changed judge stops `eval run` at $0, before the Judge Gate and any agent call** (#871, decisions 107.8 and 144.3): when the suite has a compact baseline of the tier (and `--no-baseline` was not given), `--save-baseline` was not asked for, and a judge's surface differs from the one the baseline recorded (or the section waits for a rescore), `eval run` and the eval stage of `gate run` end with exit 8 (`eval-blocked`), naming the suite and the changed judges, with `agboss eval rescore-baseline --from-run <run.json> --save-baseline` as the `nextCommand`. A baseline measured under one judge cannot be compared with a scoring by another: the agents are not run and not blamed. `agboss explain eval.judge-changed` says it. **Migration:** after editing a judge, rescore the baseline, or measure again with `eval run --suite <name> --save-baseline`.
