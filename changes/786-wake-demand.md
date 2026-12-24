---
section: Added
issue: 786
---

**A worker pool may rest at zero: the wake demand** (#786): `app.readClusterDemand({ buildId? })` counts, from the stores,
the work that needs a live worker — running roots and children no live instance holds, queued ones, pauses and notices due
now, due actions of a hold policy, unfinished erasures, an operator's cancel, stop, unpause or lift that died half-way — and
leaves out what rests: a held execution that waits for an operator, one that rests paused, a pause whose deadline is ahead, a queued shadow of an experiment (#1665), which leaves
`agboss.cluster.roots.queued` and `agboss.cluster.roots.oldest_queued.age` too. Two gauges show it: `agboss.cluster.roots.unleased` and
`agboss.cluster.wake_demand` (`queue`, `tier`). Both speak for one pool: the queued roots pinned to its build or to none, or
with `buildId` a canary's own. A queued root pinned to a build with no worker wakes no other pool; the gauge
`agboss.cluster.roots.unclaimable` (`state`) counts it, and the log warns when no such build exists.
`kedaWakeQueryOf(driver, { primaryBuildId? | buildId? })` returns the query a KEDA scaler asks
at zero pods; it is the store package's (`StorageDriver.kedaWakeQuery`), and a driver without one is refused.
For a store of your own: new optional methods `ExecutionRecordRepository.countUnleasedRunningRoots`,
`PausedExecutionRepository.countDueActions`, `RootExecutionQueueRepository.countDemand`,
`ChildExecutionQueueRepository.countDemand`, `ExecutionLeaseRepository.countUnfinishedErasures`,
`ExecutionLeaseRepository.planHoldAction` and `countDueHoldActions` (a column on the fence row) and
`ClusterLeaseCoordinator.filterLiveLeases`, proved by `wakeDemandContract` of `@agboss/core/testing/contracts`. Until a store
has them the read is refused (`store.deployment-unsupported`) and the gauges stay empty, never `0`. The built-in SQLite store
adds a partial index on its running records when it opens.
The answer of a branch withdrawn meanwhile, which no step can take, is now closed as not taken by the recovery sweep.
