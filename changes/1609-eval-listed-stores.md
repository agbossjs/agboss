---
section: Fixed
issue: 1609
---

**Eval runs and shadow replays never touch the stores listed in `@Application({ providers })`** (#1609). `runEvalSuite`, `agboss eval run` and a shadow replay swapped the `@DatabaseStorage`, `@ClusterStorage` and `@ObjectStorage` drivers for stores in memory, but ran on a store class listed in `providers` as it was: attempts wrote their executions, turns, spend and queue rows into it, and read what was there. Now every listed store, found by the contract it extends, is the attempt's own in memory, and the listed one is never constructed. A component that injects a store by the store's own class, or behind a token of the project's, cannot be given one in memory: the run is refused before anything is constructed with `EvalStoreError` (`code: "eval.store-not-isolated"`, exported from `@agboss/core/eval`). Inject the contract instead (`CostLedgerRepository`, not `MyCostLedger`). A suite of one node refuses such a component too.
