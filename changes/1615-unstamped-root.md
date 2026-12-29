---
section: Fixed
issue: 1615
---

**A queued root is not failed because its build stamp met a busy store** (#1615): the stamp is written before the first
checkpoint, and two gaps let it end a root `failed` of which nothing had run. On SQLite a "database is locked" was taken for an
unknown outcome, or not tried again, when another call of the same instance wrote or opened a `runOnce` transaction in that
moment. It now waits for the lock like any other call, and an operation of several steps is still never tried again once one
of them wrote. And the calls of `ExecutionRecordRepository.builds` had no bound and were no hand-over under a lease. They are
bounded as the other store calls are (`sweepSnapshots` and `forgetExecutionBuilds` by 5 minutes) and named `builds.<method>`
in `store.call-timeout` and `agboss.instance.store_calls.timed_out`. A frozen store of your own is bounded too. No migration.
