---
section: Fixed
issue: 1609
---

**A turn an eval case wrote is no longer kept for ever past a thread's limits, and the store contracts hold two more rules** (#1609). `pruneThreadTurns` of the in-memory and SQLite record stores named the `written` turns past `@Memory({ keptHistory })` but never removed them: now every turn that is not `running`, `paused` or `queued` goes. For store authors: `threadPruningContract` has a case for `written` records and one for limits that are none (a `RangeError`, nothing removed), `assertKeptLimits` is exported from `@agboss/core/stores` for that check, and `reflectionRollupContract` writes pause phases with a name of 64 characters, the longest `assertReflectionWrite` accepts: a `run_phase` column needs 78 characters. A store of your own that lists the ended statuses in its delete must add `written`. The erasure contract's race of a root saved while its tree is collected no longer demands that one sweep collects every tree: a store may leave a locked row (`SKIP LOCKED`) to a later sweep, and a tree whose data is still held is never collected.
