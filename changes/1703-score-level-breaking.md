---
section: Changed
issue: 1703
---

**Breaking: `ScoreAnswer.score` is the provider's fractional expected level; the integer is the new `level`** (#1703): a decision
model such as `google/gemini-decision-2` answers a `Decision.score` question with a finite number in `[0, levels - 1]` (for example
`1.73`) and the probability of each level, which the 0.1.3 reading refused as `model.decision.invalid-response` (`expected int`).
`score` now keeps that value as the provider gave it. The new `level` is the integer the answer lands on: the argmax of the
provider's level probabilities when it returns them (`levelBy: "probabilities"`), else `Math.round(score)` clamped to the range
(`levelBy: "rounded"`); a tie goes to the lower level. Read `answer.level` where you read the integer `score` before — a judge's
threshold, a router's condition, the `legend` (keyed by level index). The framework itself reads no `score` for any of them, so
nothing in the language moved; your code does. A cassette recorded with integer scores still validates: its `level` is computed
the same way, and `score` is the integer it held. The execution record's `decisions` keeps `level` and `levelBy` beside `score`.
