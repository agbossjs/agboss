---
section: Added
issue: 1596
---

**The store contracts prove a cluster lease store across both of its backends** (#1596, found by agbossjs/redis#59):
`ClusterExecutionLeaseRepository.databaseDataMap()` (inherited from `ClusterFenceRows`) gives the data map of the database lease
store it hands its fence rows to, and the erasure contract declares it beside the cluster store's own `dataMap` — a cluster
store that declares only what its cluster holds (Redis) needs no test-side subclass; its world's `rawRows()` reads the
database's fence rows beside its keys. The core runs the erasure contract on a cluster lease store over SQLite. The cluster
lease contract gains two cases: a refused bound cancel (#1552) writes nothing, and — with the new optional
`ClusterLeaseSet.marksPublishedDuring(tree, act)` hook — publishes nothing to the cluster while a granted one publishes once;
without the hook that case is skipped with its reason, never passed. `InMemoryCluster.pushesOf(tree)`
counts the pushes. No migration: existing targets compile and pass as they are.
