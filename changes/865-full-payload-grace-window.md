---
section: Added
issue: 865
---

**`RetentionOptions.fullPayloadGraceWindow` and `[retention.compaction-shorter-than-schedule]`**
(#865): opt-in duration (`Milliseconds | Ttl.Forever`, default `Ttl.Forever` / disabled, recommended
`hours(72)`) that compacts heavy payloads (`payloadCompacted: true`) of unflagged ended execution
records in bounded batches per look inside the background retention sweep on the business clock
(`ExecutionHistoryRepository.compactPayloadsBefore(cutoff, limit?)`), plus Layer-3 project-gate
warning `[retention.compaction-shorter-than-schedule]` in `agboss gate check` when
`retention.fullPayloadGraceWindow` is shorter than `gates.schedule.eval.every`.
