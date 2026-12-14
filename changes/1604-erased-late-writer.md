---
section: Fixed
issue: 1604
---

**An erased tree refuses every lease mark that can carry a person's data** (#1604, found by #1601): SQLite's
`requestPause` did not look at `erased_at`, so an operator's pause of a tree already erased wrote its free-text reason
(and the thread's history row, its actor and reason) back after the erasure. Now `requestPause`, `requestCancel`,
`requestStop`, `unpause`, `raiseFrameworkHold` and `clearFrameworkHold` on the in-memory and SQLite lease stores — and so
through `ClusterExecutionLeaseRepository`, which pushes nothing to the cluster for a refused mark — check the tree's
`erased_at` first, in the mark's own write, and refuse with `ExecutionError.Erased`, writing nothing (the refusal
`recordSteer` already gave, #1529): an `app.pause`, `app.cancel`, `app.stop`, `app.unpause`, `app.liftHold` or
`app.cancelHeld` that reaches the lease store for an erased tree rejects with it where it used to write the mark.
The contracts check it: the lease contract (an erased tree's marks), the cluster lease contract and the erasure
contract's late writers (the lease store's pause, cancel, stop and hold with their history rows). **Migration for a lease
store of your own:** refuse those six writes of an erased tree with `ExecutionError.Erased` before writing anything; the
new cases fail a store that does not.
