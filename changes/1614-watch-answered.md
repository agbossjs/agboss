---
section: Added
issue: 1614
---

**An answer recorded on an `Ingress` or `Api` instance wakes a worker** (#1614): a store may implement
`PausedExecutionRepository.watchAnswered(onAnswered, onBroken?)`, and every instance that runs the background then hears which tree has an
answer; one of them continues it within 100 ms instead of at the next recovery sweep, every 30 s. The signal is sent once the write that
records the answer committed, never fails it, and has the tenant's and the root execution's id, never the pause's. The in-memory store has
it; SQLite does not and keeps the sweep. For a store of your own: declare `StoreCapability.WatchAnswered`, and send the signal when the new
last argument of `resolveByTenantIdAndPauseId`, `isForWorkers`, is `true`; a store without the method ignores the argument.
`app.enqueueResume` no longer calls `RootExecutionQueueRepository.notifyWorkAvailable`, which woke nobody for an answer.

**A burst of answers larger than the free step slots no longer waits for the sweep** (#1614): an instance keeps the answered executions it
has no slot for and continues the next one when a slot comes free; an execution that only waits for remote children takes no room. It reads nothing while none is, loads an execution's checkpoint only once
it holds the lease, and tries for at most `@Application({ executionLimits: { maxAnswerTakes } })` at once (default 10; a value that is no
whole number from 1 is `[limits.max-answer-takes-invalid]`).
