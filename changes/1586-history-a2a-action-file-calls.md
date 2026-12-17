---
section: Added
issue: 1586
---

**A kept execution records the answers of its A2A calls, its actions' visits at any nesting depth and its files' transcriptions** (#1586):
`ExecutionRecord` and `ExecutionHistoryRecord` gain `actionCalls` (one `ActionCallRecord` per visit of an `@Action`: its
input, checked output, `oneOf` class, status and error — a void and a failed action too), `a2aCalls` (one `A2ACallRecord`
per `execute`, `send`, `reply`, `getTask`, `cancel` and `agentCard` of an `@A2AAgent`, with the settled answer, which
`outboundCalls` never held) and `fileTranscripts` (the masked transcriptions of the files its models were given); a child's
record gains the same fields plus its own `scope` and `outdatedValues`. Each is masked per execution (a child by its own
chain, #1150), a `FileDto` inside them reduced to its metadata, and stripped by `compactPayloadsBefore`. Every field is
optional in the stored JSON, so a 0.1.3 row and an `agboss executions export` line read as before with no migration; no table
changes. `agboss eval shadow-replay` serves these calls: an action by the fields it read, a child's included, and an A2A call by
`<agent>.<operation>`; a candidate that asks differently is `diverged-boundary`, a 0.1.3 record that kept none still fails
closed. The execution history contract (`@agboss/core/testing/contracts`) round-trips every field through a store and
proves its compaction, so a store satellite runs the new cases with its existing `executionHistoryContract(…)`.
