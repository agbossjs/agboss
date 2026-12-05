---
section: Changed
issue: 1462
---

**A streamed model answer has a total wall-clock ceiling, and an undo is bound by its own action's timeout** (#1462, #1453 decisions 30 and 42). Breaking, with no migration: `@ModelProvider` requires a new `maxStreamDuration` (chat HTTP drivers and transports; a `DecisionsDriver` provider does not stream and takes none) next to `timeout` — `timeout` bounds only the silence between two chunks, so a provider trickling data ran unbounded; past `maxStreamDuration` the stream fails as `ModelFailure.Timeout` (not retried, the connection closed, the breaker told), and a value above 24 hours fails `[limits.timeout-invalid]`. An automatic undo no longer waits for an undo action that never returns: it is cut at that action's own `timeout` (never past `compensationTimeout`) and recorded as a failed undo with `StepError.ActionOutcomeUnknown`.
