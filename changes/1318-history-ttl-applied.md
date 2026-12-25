---
section: Fixed
issue: 1318
---

**`@Workflow({ historyTtl })` with a duration is applied** (#1318): until now only `Ttl.None` did anything, and a duration
was checked and then ignored, so a workflow that asked for `hours(1)` kept its history, inputs and outputs included, for
the application's whole `retention.executionRecords`. Now the shorter of the two applies. `Ttl.Forever` sets no limit of
its own: the application's retention still applies. **The next look of the recovery sweep removes the records that are
already past their workflow's `historyTtl`**, those written by an earlier version included; to keep them longer, raise
`historyTtl` (or set `Ttl.Forever`) before you upgrade. **Feedback needs the record**: `app.recordFeedback` gives `false` once
it is gone, so a workflow with `hours(1)` takes no feedback an hour after a run ended. A run that rests paused while its
workflow is switched to `Ttl.None` keeps its record until it ends; then the record goes. A thread's `@Memory({ ttl })` is not affected.
`ExecutionHistoryRepository.deleteExpired(cutoff, cutoffsByWorkflow?)` takes a cutoff per workflow, and a store that
reads it declares `static store = { backend, sweepsByWorkflow: true }`. **Migration for a store of your own:** do both
(`executionHistoryContract` checks them); until then an application with a `historyTtl` shorter than its retention does
not assemble on it, `[store.history-ttl-unsupported]`. A duration in an application that sets no
`retention.executionRecords` keeps nothing and does nothing: the warning `[retention.history-not-kept]`.
`agboss create` and `agboss generate workflow` now write `historyTtl: Ttl.Forever`; they wrote `days(90)` in an application
that keeps no history.
