---
section: Fixed
issue: 1621
---

**A cancel that comes while a step's undo runs no longer runs that undo twice, and no longer hides how it ended** (#1621). When a failed step
or a failed join was being undone and the execution was cancelled, the undo action could run a second time, so a refund without protection
against repeats was paid twice. The execution now waits for the undo under way and does not repeat it. When that undo fails, the
execution fails with `ExecutionError.CompensationFailed`, which names it once, also when another instance takes the execution over; it used to end
as `cancelled`. What the undo cost is in the ledger once.

These defects were in 0.1.3 as well. There, send the call of every undo action with the idempotency key of the step
(`executionContext.step.idempotencyKey`), which is the same in both runs, to a service that honours it. No migration.
