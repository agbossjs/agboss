---
section: Added
issue: 1616
---

**Fair claiming between tenants and a cap on what one tenant runs** (#1616): `@Application({ queueFairness: { balancing, maxConcurrentPerTenant,
maxConcurrentPerTenantOnInstance, lookAgainAfter } })` (and a `queueFairness` key in a profile) makes the workers claim the durable queues — queued roots and
`AnyWorker` children — in turn between tenants (`TenantRoundRobin`, the default when `tenantContext` is declared; `TenantWeighted` by
`TenantContext.weight`, now a whole number from 1 to 1000; `TenantLeastInFlight`; `Fifo` keeps the order of 0.1.3), and keeps one tenant to its
cap of roots and children at work, in the cluster and on an instance. The order, the cap and a tenant's virtual time are one atomic step of the
claim of the in-memory and SQLite queues; the order reads no clock. Children are capped like roots, those in a process
of their own (`IsolatedWorker`) too: their process starts when their tenant has a place; a run that only waits for its remote
children leaves its place to them, so a cap of 1 deadlocks no tree, and a run whose worker died, or whose tree is held, holds no place once its
lease ran out. A paused run that is answered is never held back. While rows wait under the
cluster's cap an instance looks again after `lookAgainAfter` (5 seconds by default), so a place freed by another process is not left to the sweep. `[limits.max-concurrent-per-tenant-invalid]` refuses a cap that is no whole
number from 1, an instance cap above `maxConcurrentSteps` and a `lookAgainAfter` that is no duration above 0; `[application.fair-queue-required]` refuses a cap, or a balancing other than
`Fifo`, on a queue store that does not claim fairly: with a `tenantContext` set
`balancing: QueueBalancingStrategy.Fifo` there. Roots and the children of each depth have turns of their own, so one tenant's children never
take another's root its turn. New tenants that keep arriving starve none that waits (except under `TenantLeastInFlight`). New metrics `agboss.cluster.queue.tenants_active` and `agboss.instance.queue.quota_skips`
(labels `queue`, `scope`; never a tenant). Store contract, all optional and declared by `static readonly claimsFairly = true`:
`claimNextQueued(eligibility, codecs, fairness)`, `claimFirstByStatusQueuedOrderByDepthDesc(eligibility, fairness)`,
`findQueuedIsolatedWorkerChildren(limit, eligibility, fairness)` and `claimIsolatedWorkerByTenantIdAndExecutionId(tenantId, executionId,
eligibility, fairness)` take a `QueueClaimFairness`,
`markWaitingForChildren()` (fenced by the lease token), `hasQueuedUnderCap()`, `countActiveTenants()`, the row fields `tenantWeight`, `isWaiting` and `fairCharge`, the
data-map collections `tenant_queue_state` and `queue_system_time`, `static store = { backend }` on the queues; and four standalone contracts, `rootQueueFairnessContract`, `childQueueFairnessContract`,
`tenantCapContract` and `tenantQueueStateErasureContract` (no part of `storeConformance`).
