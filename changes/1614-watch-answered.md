---
section: Added
issue: 1614
---

**An answer recorded on an `Ingress` or `Api` instance wakes a worker** (#1614): a store may implement
`PausedExecutionRepository.watchAnswered(onAnswered, onBroken?)`, and every instance that runs the background then hears which tree has an
answer and continues it at once instead of at its next recovery sweep, up to 30 s later. The signal is sent by the write that records the
answer, only if that commits, and has the tenant's and the root execution's id, never the pause's. The in-memory store has it; SQLite does
not and keeps the sweep. For a store of your own: declare `StoreCapability.WatchAnswered`, send the signal when the new last argument of
`resolveByTenantIdAndPauseId`, `isForWorkers`, is `true`; one without the method ignores the argument. `app.enqueueResume` no longer
calls `RootExecutionQueueRepository.notifyWorkAvailable`, which woke nobody for an answer.
