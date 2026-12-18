---
section: Added
issue: 1613
---

**The execution stream store** (#1613): the new infrastructure contract `ExecutionStreamRepository` keeps one gapless, monotonically sequenced timeline per execution tree, readable from any `afterSequence` cursor on any instance, with a ring buffer (`firstAvailableSequence` says where it begins) and an `erased_at` check inside each write and read. The built-in in-memory default and `SqliteExecutionStreamRepository` (two additive tables, no schema stamp change) ship, with their data map and erasure proof. `executionStreamContract` and `storeConformance({ stores: { executionStream } })` in `@agboss/core/testing/contracts` let a store package prove its own. Nothing writes to it yet: `app.watchExecution`, the SSE helpers and `agboss executions watch` follow in the same issue.
