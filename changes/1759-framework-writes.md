---
section: Fixed
issue: 1759
---

**The effect guard no longer refuses what the framework writes for a step** (#1759). A project that extends a store or
the `Logger` over its own client, and says honestly that the client `writes-db`, got `idempotency.unprotected-write`
when an `idempotent` action called `Idempotency.runOnce`, `sendOnce` or `Files.save`; `Idempotency.fenced` failed as a
lost lease; the spend of a `DecisionModel` or `Embeddings` call was written only before the next checkpoint; and a
`StepLogger` line was lost. These calls now work, on the application and in `testUnit`. A dry run writes the log lines
too and no longer lists them in `simulation.effects`. The step's own code is judged as before, the `execute` of
`runOnce` included: a `writes-external` call in it is still refused.
