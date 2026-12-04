---
section: Breaking
issue: 1471
---

**A root's fence row is not born before its minted thread id is checked** (#1471): `ExecutionIdentity.isThreadPending` (also on `TreeKeys`) marks the claim of a root whose thread id is minted afterwards; that claim keeps the execution id and writes no `agboss_tree_fences` row, and the claim that names the thread (the run's second claim, `threadBoundTo`) births it. A refused (`ExecutionError.InvalidMintedId`) or exhausted thread id therefore leaves only the kept execution id and the budgets' `maxSpend()`. For a lease store written outside the core: skip the fence row for a root claim with `isThreadPending: true`.
