---
section: Added
issue: 867
---

**`gates.yaml` `eval.noBlindNodes` also gates the end of the `eval` stage of `agboss gate run`** (#867, #1464): a trigger with an `eval` stage checks the blind nodes over the stage's fresh run reports and the committed baselines of the suites it did not run, and stops with `[eval.blind-nodes]` (exit 7) after the suites passed; `gate check` inside `gate run` no longer repeats the `coverage` check for such a trigger, and a trigger with no `eval` stage keeps it in `gate check`.
