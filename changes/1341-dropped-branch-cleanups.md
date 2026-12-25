---
section: Fixed
issue: 1341
---

**Dropped join branches run their `onInterrupted` cleanups** (#1341): when a join dropped a branch
(a sibling failed, a quorum or race was decided, or the join's deadline passed), the branch was
aborted without running its `executionContext.onInterrupted` cleanups. Dropped branches now run
their cleanups awaited in LIFO order with the new `InterruptReason.Dropped = "dropped"`, bounded
by `executionLimits.shutdownTimeout`, before `JoinFailed` / `QuorumNotReached` undos or `.onError`
start on a failing join and before the next step runs or `app.execute()` resolves on a succeeded
quorum or race.

Execution-level reasons (`Paused`, `Stopped`, `Cancelled`, `HandedOver`) and the step's own
`TimedOut` win over `Dropped` when both occur concurrently. Throwing cleanups report to
`onInterruptCleanupError` without skipping remaining cleanups or failing a succeeded quorum, normal
branch completions never run cleanups, nested tool calls inside a dropped `@Agent` branch run their
own cleanups with `Dropped`, and branches with no cleanups registered incur no timer or wait. No
migration.
