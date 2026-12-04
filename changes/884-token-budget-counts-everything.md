---
section: Changed
issue: 884
---

**`--max-tokens` counts what `--max-spend` counts** (#884, spec decision 95): the suite's spend meter charges a run's own turns, each model `@Judge`'s calls and each metamorphic variant's turns — the same calls `totalUsd` adds up — so a suite with judges and variants can no longer use five to ten times its token limit. An `EvalCheckResult` carries `spentTokens` beside `spentUsd` (a model judge's, the variants'; stored reports read it back).
