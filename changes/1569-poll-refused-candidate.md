---
section: Added
issue: 1569
---

**`Channel.poll` is told which candidates the core already refused** (#1569): an outcome from `poll`
(`ChannelOutcome.decided` / `.replied`) may name its source with an opaque `candidateId` (1 to 256
printable ASCII characters, no space). When the core refuses it (`permitAnswer`, the respondent, the answer
DTO, a reply no `@ChannelInterpreter` reads), the id is kept on the pause (at most 64, oldest dropped
first, cleared when the pause closes or is reassigned) and handed back as `ask.refusedCandidateIds` and
`ask.lastRefusedCandidateId`, so a channel skips what it was refused and a model interpreter is not called
again for the same comment. `PollSchedule.refusedCandidateId` and `PausePollFields.refusedCandidateIds`
are the store side (kept inside the pause record; no schema change). A malformed id is an invalid outcome.
No migration: a channel that names no candidate behaves as before.
