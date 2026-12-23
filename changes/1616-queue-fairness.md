---
section: Added
issue: 1616
---

**Fair claiming between tenants and a cap on what one tenant runs** (#1616): `@Application({ queueFairness: { balancing, maxConcurrentPerTenant,
maxConcurrentPerTenantOnInstance } })` (and a `queueFairness` key in a profile) makes the workers claim the durable queues — queued roots and
`AnyWorker` children — in turn between tenants (`TenantRoundRobin`, the default when `tenantContext` is declared; `TenantWeighted` by
`TenantContext.weight`; `TenantLeastInFlight`; `Fifo` keeps the order of 0.1.3), and keeps one tenant to its cap of running roots and children, in
the cluster and on an instance. The order, the cap and a tenant's virtual time are one atomic step of the claim of the in-memory and SQLite
queues, and the running rows are counted live, so a worker killed with `SIGKILL` leaks no place. `[limits.max-concurrent-per-tenant-invalid]`
refuses a cap that is no whole number from 1 and an instance cap above `maxConcurrentSteps`. New metrics `agboss.cluster.queue.tenants_active` and
`agboss.instance.queue.quota_skips` (labels `queue`, `scope`; never a tenant). Store contract: `claimNextQueued(eligibility, codecs, fairness)` and
`claimFirstByStatusQueuedOrderByDepthDesc(eligibility, fairness)` take a `QueueClaimFairness`, `QueuedChildExecution.tenantWeight`,
`countActiveTenants()`, the data-map collection `tenant_queue_state`; and three standalone contracts,
`rootQueueFairnessContract`, `childQueueFairnessContract` and `tenantQueueStateErasureContract` (no part of `storeConformance`). A child of a
running root counts toward the cap and is never held back by it, so a cap cannot deadlock a tree.
