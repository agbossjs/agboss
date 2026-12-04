---
section: Added
issue: 1030
---

**`retention.idleThreadTtl`** (#1030, spec decision 99): `@Application({ retention: { idleThreadTtl: hours(24 * 90) } })` removes a memory thread idle for that long — its records, summaries, owners and pause answers, never a thread of a live or paused tree — for every workflow with no `@Memory` of its own; a workflow's own `@Memory({ ttl })` (a duration, or `Ttl.Forever`) wins. `Milliseconds | Ttl.Forever`, default `Ttl.Forever`; counted on the business clock. The `ExecutionRecordRepository` contract gains a conformance case: more paused threads than one look reads, all older, never keep a newer idle thread from being swept.
