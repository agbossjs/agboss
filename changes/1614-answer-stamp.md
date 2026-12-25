---
section: Fixed
issue: 1614
---

**An answer no longer moves an execution to another build before that build holds it, and `app.unpause` checks the build** (#1614, #1465):

- `app.resume`, `app.enqueueResume` and a channel's or a poll's answer recorded this build on the execution before the person's permission
  was checked and before the lease. So a refused person could move an execution to another build, and a build that never held it counted
  as the last one. Now the answer is only checked against the build that wrote the checkpoint; the build is recorded under the lease, by
  whoever takes the answer. If another build moved the execution on in between, the answer stays recorded and is left to a build that may
  continue it, with the warning `recovery.incompatible`.
- `app.unpause` continued an execution whatever build it was. Now a build that may not continue it is refused with
  `ExecutionError.IncompatibleResume` and the execution stays paused.
- An answer another build accepted could fail an execution: the build that found it checked it against its own form only inside the step.
  Now every recorded answer is checked under the lease, before the pass: if one lacks what this build's form requires, or has a field it does not
  know, at any depth, this build takes nothing of the execution, which waits for a build whose form takes the answer. Nobody who answers is
  refused for it, and `app.cancel` still ends the execution. Each instance warns with
  `recovery.incompatible` every hour while the answer waits, and counts the pause once in the metric
  `agboss.instance.resume.skipped_answer` (`agboss_instance_resume_skipped_answer_total`).
- The same holds for a child on another worker, at any depth: a worker whose form does not take the answer consumes nothing and fails nothing.
  The child is queued again, only for a worker of the snapshot of the instance that holds the execution, and stays queued until one starts.
  Meanwhile the execution's other questions are answered and expire as usual, and a pause or a cancel holds for the child too.
- An answer to a task this build does not have is `ExecutionError.IncompatibleResume`: the build is checked before the form of the answer.
- The store checks the lease's token in the transaction that records the build, so a process that stalled past its lease, or was taken
  over, no longer records itself (`ExecutionError.Fenced`, a hand-over).

**For a store of your own:** `BuildStamp` has a `leaseToken`; `builds.stampExecution` must refuse one the lease row does not hold (no row
too) and write nothing. Declare `static store = { backend }` on the records, the same as on the lease store: without it an application
gives no token, only the holder's own process checks the lease, `agboss check` and the start warn
(`application.records-backend-undeclared`), and `storeConformance` fails. The new suite is `executionRecordLeaseContract`, or `stores.executionRecordLease` of `storeConformance`, over the records and the leases of one
database.
