---
section: Fixed
issue: 1689
---

**An `app.enqueue` that stood still until its root had run and was no longer kept says so** (#1689). It rejects with
`ExecutionError.AlreadyTerminal` and `details.wasAccepted`: the root was accepted, and a repeat could be a second execution. When
nobody knows what became of the accepted root, it is `StoreError.OutcomeUnknown` with the same `details.wasAccepted`. A queue row
whose tree is over for good is claimed once and ends `failed`, instead of being put back and claimed again without end; the
log says why (`root-queue.ended-unrun`), and its business key stays used. An `enqueue` refused before its row is saved closes the id it claimed, so the row of that id goes with a later sweep. A root saved again under the id of an execution that ended and
is no longer kept is not queued a second time: the queue answers `ended`, a new outcome of `RootExecutionQueueRepository.enqueue` that a custom store has to give as well,
and `app.enqueue` rejects with the same `AlreadyTerminal`. That holds from the moment the queue's sweep removes the ended row
(`deleteExpiredBefore` notes it on the root's id in the same transaction); the row of a paused root stays until its lease was removed, without its input and its business key once
the retention of the row is over, and
no lease is removed while its root waits or runs in the queue. A root
that was cancelled before a worker took it is over in the same way: an `app.enqueue` that was still saving it, its answer lost, is refused too and does not queue it anew; and the row its tree left in `agboss_tree_fences` is now removed. A custom store has to do the same.
