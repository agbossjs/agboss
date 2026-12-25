---
section: Breaking
issue: 1890
---

**`app.pause` holds a root that still waits in the durable queue** (#1890): it answers `paused` and no worker starts the root until
`app.unpause`, which queues it again in its place and answers at once. `app.unpause` therefore resolves with `UnpauseOutput`: an
`ExecutionOutput` as before, or `QueuedUnpauseOutput` (`status: "queued"`, the ids and `queuedAt`) for a root that never began. Until
now the call answered `not-running` and the root ran. A paused root is taken by a cancel, a stop and an erasure as a queued
one; `agboss.cluster.roots.paused` counts them. **A store of your own** implements three more methods of `RootExecutionQueueRepository`
(`parkByTenantIdAndExecutionId`, `unparkByTenantIdAndExecutionId`, `findParked`) and `countByStatus` answers `parked`; the
contract suite covers them.
