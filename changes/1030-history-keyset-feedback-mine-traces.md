---
section: Breaking
issue: 1030
---

**The execution history pages by a keyset, takes feedback atomically, and `eval mine-traces` reads it at $0** (#1030):
`ExecutionHistoryRepository.query(search)` replaces `findAllByStartedAtBetween` and
`findAllByTenantIdAndStartedAtBetween` (and `ExecutionHistoryQuery` / `TenantExecutionHistoryQuery`, now
`ExecutionHistorySearch`): the filters — tenant, period, workflow, route signature, status, feedback, anomaly —
run in the store over its indexes, and the cursor is the position `(startedAt in UTC milliseconds, tenantId,
executionId)` of the last record, so a page is as full as its limit and a record written or removed between two
pages never makes another skipped or repeated. `app.listExecutions` filters by workflow and status in the store.
A record has `feedback` and `anomalies`; `ExecutionHistoryRepository.appendFeedback(tenantId, executionId, entry)`
appends one entry atomically (`false`, no row made, for an execution it does not hold) and `save` keeps the
feedback, the anomaly marks and the first `startedAt` of the row it replaces, so feedback is never lost to the
save that finishes its execution, in either order. `ExecutionHistoryStatus.Running` is the header row written
before the first step (identity and time, no input, no step); the retention sweep prunes a header whose root is
ended or gone (`deleteRunning`). `agboss executions export` and `eval mine-traces` leave `Running` rows out unless
`--include-running`. New: `app.recordFeedback({ tenantId, executionId, score, kind, tags, comment, outcome })`
masks `comment` and `tags` by the workflow's PII policies and rejects with `HistoryError.NotConfigured`
(`history.not-configured`) when no workflow keeps a history; `agboss eval mine-traces` clusters kept executions
into judge-human disagreements, negative feedback, tool-approval declines and edits, incidents and abandoned
threads — structure only by default, free text only with `--show-text` inside an envelope marked untrusted and as
from production — proposes draft intent changes for cohorts that agree in direction, and `--promote-drafts` writes
drafts (`source: trace`, with provenance) that are never approved cases. A store outside the core implements `query`,
`appendFeedback` and `deleteRunning` and stores `feedback` and `anomalies` (the store contract suite has the cases);
a SQLite file made before this build must be recreated. Migration: call `query({ from, to, tenantId, limit, cursor })`
where the two finders were called.
