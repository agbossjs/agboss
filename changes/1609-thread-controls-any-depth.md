---
section: Fixed
issue: 1609
---

**`app.cancel`, `app.stop`, `app.pause`, `app.unpause` and `app.steer` reach a thread's live execution however many newer executions the thread has** (#1609): each read the thread's last 20 records and looked for the live execution among them, so 20 executions queued behind a running one hid it. A cancel or stop from another instance answered while the execution ran to its end, a pause froze only what waited, `app.unpause` threw `PauseError.NotPaused` and the execution stayed frozen, `app.steer` threw `ExecutionError.AlreadyTerminal`, and `app.listHeld({ threadId })`, `app.liftHold` and `app.cancelHeld` did not find its hold. They now read the thread's records until there are no more; so does the part of a cancel that ends a `queued` record whose queue row is gone. The holds of a thread are looked for among its executions that are not over. No store contract changes, no migration; an execution left frozen this way is lifted by `app.unpause` again.

**An expiry that reassigns escalates in an eval case with `passTime`** (#1609, #884): `PauseExpiration.reassign(…)` was judged by the runtime's clock, for which the deadline had not passed, so the store refused it and the pause never moved. It is now due, and its new deadline counted, by the case's business time, as every other expiry; a working calendar's own timeout stays on the runtime's clock. Outside an eval nothing changes.

**A reassigned pause clamped by a quorum's deadline is the quorum's** (#1609, #945): a pause that had waited under its own deadline, reassigned past its quorum's, was recorded as bound by the run's deadline, so at that instant the whole execution failed with `LimitError.Deadline` instead of the join deciding (`StepError.QuorumNotReached` or its answers). The run's real deadline, read from the checkpoint, now tells the two apart. No migration; a pause already recorded so keeps its bound until it is reassigned under a deadline of its own.
