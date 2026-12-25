---
section: Added
issue: 786
---

**Split-backend wake demand, tenant cap, and active tenants** (#786, #1616): when `rootQueue` and `childQueue` may be on different backends
(`static store = { backend }`, fail-closed when either omits it — for example PostgreSQL roots/records and Redis children), core coordinates
across both backends while leaving single-backend deployments unchanged with zero extra queries:

- **Wake demand (`#786`)**: `clusterDemandOf` pages `ChildExecutionQueueRepository.listDemandByRoot` (stable `(tenantId, rootExecutionId)`
  cursor, omitting queued children wake-refused for `query`, returning `runningExecutionIds` capped by `maxRunningIds`, defaults
  `childDemandPageSize = 200` in `1..1_000`, `childDemandMaxRoots = 2_000`, and `childDemandMaxRunningIdsPerPage = 1_000` on
  `ClusterDemandOptions`), checks database-owned eligibility with `ExecutionRecordRepository.filterChildDemandRoots` (erasure, freeze/ending
  fences, and `query.workflows` for `acceptsQueuedChildren`, plus build-scoped `agboss_wake_refusals` for `isRunning` without regard to the
  root's lease — a `root` refusal hides running children, never queued ones), and checks
  `runningExecutionIds` of `isRunning` roots via `executionLeases.filterLiveLeases` (and `filterRetiredLeases` in one batched read for
  non-live children so retired leases never count as dead work) in batches of `childDemandPageSize`. Missing
  `filterChildDemandRoots` or `filterLiveLeases` fails closed with `StoreError.DeploymentUnsupported`. When truncated,
  `ClusterWakeDemand.isTruncated` is `true`, `totalWakeDemand` is fail-closed to `Math.max(1, sum)`, and `metrics.wake-demand-truncated` is
  warned once while truncated (never with tenant IDs).
- **Cross-backend `maxConcurrentPerTenant` & `TenantLeastInFlight` (`#1616`)**: both queues expose optional
  `activeCountsByTenant(options?)` (honoring `options.areLeasesElsewhere` so running rows without local leases stay counted until they end).
  Before claiming or calling `hasQueuedUnderCap` / `findQueuedIsolatedWorkerChildren`, core reads the other backend's counts and passes them
  as `QueueClaimFairness.externalActiveByTenant`, added to the store's atomic local count. Missing `activeCountsByTenant` on either split
  queue fails closed at startup with `StoreError.DeploymentUnsupported`. `maxConcurrentPerTenant` is a throttle: simultaneous claims across
  two backends may transiently exceed it and self-correct on the next claim; hard cost limits belong to `@Budget`.
- **Active tenants gauge (`#1616`)**: `root-queue-gauges.ts` computes a bounded paged union of `listActiveTenants` across split backends
  (`pageSize = 500`, `maxTenants = 10_000`, sorted by `tenantId`), warning `metrics.active-tenants-truncated` once on truncation and emitting
  only the integer cardinality (never tenant IDs).
- **Built-in stores & contracts**: implemented on SQLite (with partial indexes for open tenants and demand roots, and row-value cursor seek)
  and in-memory stores, plus `filterLiveLeases` on both lease repositories; published `splitQueuesContract` (14 cases) in
  `@agboss/core/testing/contracts` with broken-store fixtures catching every case.
