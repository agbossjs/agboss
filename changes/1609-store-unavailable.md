---
section: Changed
issue: 1609
---

**A run no longer ends `failed` because a store call met a lost connection** (#1609). New `StoreError.Unavailable` (`store.unavailable`): the call changed nothing and can be tried again. A store of your own throws it for a read whose connection was lost, a write that was never sent, a deadlock or serialization failure and a server that is read-only during a failover; `StoreOutcomeSource.Store` is new for the last two. Under a lease it hands the tree over, as `StoreError.OutcomeUnknown` does, and the next holder goes on from the last checkpoint; before, the run ended `failed` and its steps were undone. An accepted root is tried again when it happens before its first step. SQLite's `StoreError.LockTimeout` is treated the same way in both places. `isStoreOutcomeUnknown` is `false` for both, and an error the application's own code throws inside `Idempotency.runOnce` hands nothing over. A `switch` over `StoreErrorKind` or `StoreOutcomeSource` gets one more case.
