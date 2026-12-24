---
section: Security
issue: 1763
---

**A `sensitive` field is hidden in OpenTelemetry spans and in `result.record`, as in the history** (#1763): a span's input, output and metadata, and the `scope`, `outdatedValues`, `actionCalls` and `a2aCalls` of `result.record` (`includeRecord: true`), went through the PII policies only, so an A2A peer's `sensitive` contract field no pattern finds left the process in clear. Every field named like a `sensitive` one of the workflow is now its placeholder there, and in an application where any workflow has a `sensitive` field — one that takes `WorkflowStartTextDto`, whose `author` is, among them — an error in every span is told by its class and code only, `TypeError (card-refused)`; its masked text is in the history. `result.output` is unchanged. To upgrade: read a sensitive value from `result.output`, not from `result.record`. No migration.
