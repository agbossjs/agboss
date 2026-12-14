---
section: Fixed
issue: 1601
---

**An erasure clears the pause reason a cluster cached** (#1601, found by #1596): `ClusterExecutionLeaseRepository.markErased`
cleared only the database, so the cluster kept the last pushed pause reason — free text, possibly personal data — after the
tree was erased (the core's `InMemoryCluster` did; Redis cleared it by overriding `markErased`). `ClusterLeaseCoordinator` has
a new **required** method, `markErased(tree: ExecutionTree): Promise<void>`: it drops the tree's cached reason and marks the
tree erased for good, so a later `publishMarks` never writes the reason again. The wrapper commits the database's
`erased_at` first, then erases the cluster whatever the database answered, and rejects when the cluster fails, so the
erasure runs again. `InMemoryCluster.keptRows()` lets a test sweep what the double keeps; the core's erasure target on a
cluster lease store now reads it. **Migration:** a coordinator of your own implements `markErased` (a no-op if it caches no
reason); a `ClusterExecutionLeaseRepository` subclass that erased its cluster in its own `markErased` override drops it.
`ClusterFenceRows` no longer implements `markErased` (the database-only erasure it gave is what left the cluster's text
behind): `ClusterExecutionLeaseRepository` does, and a class that extends `ClusterFenceRows` directly implements it.
