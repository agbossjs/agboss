---
section: Changed
issue: 1843
---

**Cross-tenant reservations for application budgets** (#1843, #1609):
`OutboundCallRepository` adds a required abstract method
`findAllPendingByCounters(counters: readonly CostCounter[]): Promise<readonly PendingCallCost[]>`.
Application-scope dollar budgets now load pending priced outbound calls from every tenant matching
their counters before reading the ledger, deduplicating with tenant scans and local holds without
colliding across tenants sharing an `idempotencyKey`. When only an application cap needs pending
calls, the per-tenant scan is skipped.
