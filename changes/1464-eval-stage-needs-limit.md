---
section: Changed
issue: 1464
---

**An eval stage of `gates.yaml` must have a limit in tokens, and the hidden run's age is not asked of a pull request** (#1464, #864, decision 137): `gates.<trigger>.eval.maxTokens`, else the project's `eval.maxTokens` (a new project-wide line, a whole number from 1), is the limit every eval stage of `agboss gate run` stops at; a stage with none is `gates.invalid` (exit 7) before a suite is loaded or a model is called — no default is assumed and no stage runs unbudgeted. `maxSpend` still needs its `maxTokens` beside it. `holdoutMaxAge` on the `pull-request` gate is `gates.invalid` (exit 7) at policy validation, as `holdout: true` on `pull-request` and `protected` already was, instead of `eval.holdout-unavailable` (exit 8). **Breaking:** a `gates.yaml` with an `eval` stage and no `maxTokens` is refused; add `maxTokens` to the stage or `eval: { maxTokens }` to the project.
