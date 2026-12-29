---
section: Breaking
issue: 1609
---

**A record store finds the open roots of a thread: `ExecutionRecordRepository.findOpenRootsByThread(tenantId, threadId)`** (#1609). `app.cancel`, `app.stop`, `app.pause`, `app.unpause`, `app.steer` and the holds of a thread find its live execution by it. It answers an `OpenRoot` (`id`, `runId`, `threadId`, `tenantId`, `workflow`, `status`, `configVersion`; exported by `@agboss/core` and `@agboss/core/stores`) for every record of the thread that names a run and is `queued`, `running` or `paused`, oldest first, without a limit, and reads no text of a record.

**Migration.** The in-memory and SQLite stores have it; a SQLite file gets the index `terns_open_roots_idx` when it is opened. A store of your own implements the method, which is abstract, and adds a partial index on the tenant and the thread over those records ([Your own store](https://github.com/agbossjs/agboss/wiki/Your-own-store)); `executionRecordContract` has its cases, "the open roots of a thread". A store that extends the in-memory or SQLite one inherits it.
