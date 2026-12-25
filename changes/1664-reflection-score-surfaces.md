---
section: Added
issue: 1664
---

**`agboss reflect score` and `POST /control/v1/reflections/score-sample`** (#1664): have the certified judges of an application score a share of a
workflow's kept runs, from a terminal or with the control plane's `operate` capability. Neither runs without a limit in dollars: the command needs
`--max-spend`, the route `maxSpendUsd` or the host's `reflectionScoring.defaultSpendUsd`, and `reflectionScoring.spendCeilingUsd` lowers a larger one. A judge that is
not certified as it runs is `reflection.judge-refused` (exit 8, `409`). A client that disconnects stops the scoring after the call under way; the same request under its
key goes on. With `--remote` the command makes a key when none is given, and when the answer does not come in time it names the command that goes on under it, so a
repeat never starts with fresh limits.

**A scoring can be asked again** (#1664): `scoreSample({ idempotencyKey })`, `--idempotency-key` and the route's `idempotencyKey` give a repeated request the first
one's report for 24 hours and start no second paid batch; after a crash the work goes on with what is left of the limits. A key in use is
`ReflectionScoreKeyError` (`reflection.score-key-in-use`, exit 4, `409`).

**For a store of your own:** `ReflectionRollupRepository` has two more methods, `claimScoreRequest` and `updateScoreRequest`, and a fifth table,
`agboss_reflection_score_requests`; the published contract checks them.
