---
section: Fixed
issue: 1604
---

**An erased tree refuses every lease mark that can carry a person's data** (#1604, found by #1601): SQLite's
`requestPause` did not look at `erased_at`, so an operator's pause of a tree already erased wrote its free-text reason
(and the thread's history row, its actor and reason) back after the erasure. Now `requestPause`, `requestCancel`,
`requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `clearSteer` on the in-memory
and SQLite lease stores — and so through `ClusterExecutionLeaseRepository`, which pushes nothing to the cluster for a
refused mark — check the tree's `erased_at` first, in the mark's own write, and refuse with `ExecutionError.Erased`,
writing nothing (the refusal `recordSteer` already gave, #1529): an `app.pause`, `app.cancel`, `app.stop`,
`app.unpause`, `app.liftHold` or `app.cancelHeld` that reaches the lease store for an erased tree rejects with it where
it used to write the mark. `markErased`, the one write an erased row takes, now also clears the framework's hold in the
same write (its reason, build and instants; `hold_epoch` and the fence stay): an erased held tree is held by nobody, so
`app.listHeld`, the held gauge and the readiness report's `held-executions` stop counting it, and `InMemoryCluster`'s
coordinator drops the hold it cached and keeps none from a later push. The erasure's phase 1 skips a tree another
erasure marked erased since its page was read (its cancel refused with `ExecutionError.Erased`) instead of failing the
request. The contracts check it: the lease contract (an erased tree's marks), the cluster lease contract and the erasure
contract's late writers (the lease store's pause, cancel, stop and hold with their history rows). **Migration for a
lease store of your own:** refuse those eight writes of an erased tree with `ExecutionError.Erased` before writing
anything, clear the hold's columns in `markErased`, and have a cluster coordinator's `markErased` drop a cached hold;
the new cases fail a store that does not.
