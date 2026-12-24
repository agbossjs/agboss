---
section: Changed
issue: 1689
---

**An erasure waits for running work** (#1689). `app.eraseData` and `agboss erase` answer once the work of the erased trees has
ended.

- **An erasure takes longer**: one that reaches at least one tree takes a lease's length (30 s) more, once for the whole request.
  `agboss erase` says so before it waits. A request that reaches no tree, an actor's and a dry run do not wait. An HTTP client's
  timeout has to be longer than `undoDrainTimeout` and these 30 s together. In a rolling deploy, finish the rollout before you ask
  for an erasure.
- **In a test** the wait is on the test's clock: move it, `const erasing = app.eraseData(…); await clock.advance(seconds(31));
await erasing`. A test that only awaits the erasure of a tree waits for ever.
- `app.resume`, `app.unpause` and `app.cancel` reject with `ExecutionError.Erased` when the tree is erased while they wait for it.
- Pass `executionContext.signal` to your clients, and make an effect that must not follow an erasure through `fenced`, `sendOnce` or
  `runOnce` ([Erasure](Erasure#code-that-still-runs)).
- **For a store author**: `ExecutionLeaseRepository.treeGoneOf` is asked beside each take, renewal and reclaim of a lease and must read
  what is written, never a replica. No migration.
- **With a cluster lease store**: when the database does not answer for 30 s, the leases end although the cluster is well; the trees
  are taken over once it answers.
