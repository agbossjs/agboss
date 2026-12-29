---
section: Breaking
issue: 1661
---

**`@Memory({ keptHistory })` is required: how much of a thread is kept** (#1661). `{ maxSize: megabytes(8) }`, `{ maxTurns: 500 }`, both (the limit
reached first applies) or `KeptHistory.Unlimited`; without it the application does not start, `[memory.kept-history-required]`. The size counts what
is stored after compaction (the summaries readers see and the turns still kept), by the same measure in every store. The oldest turns past the
limit are removed where the thread's next run begins; a memory that compacts summarises them first, and a turn not summarised
yet stays until the next run does it. Only a run with no budget left to compact removes such turns, with a warning in the log
(`memory.unsummarised-turns-removed`). The workflow's own memory always counts, whatever memories its agents name. The newest turn always stays. Summaries no reader sees any more
are removed too, those of a memory the workflow no longer uses among them. A profile may change it (`memories: { "<name>": { keptHistory } }`).

**Migration (breaking):** add `keptHistory` to every `@Memory`: `{ maxSize: megabytes(8), maxTurns: 1000 }` keeps a thread under about 10 MB,
`KeptHistory.Unlimited` keeps every turn. It counts for the turns 0.1.3 left, too. For store authors: `pruneThreadTurns` takes `limits` and
`{ memory, summaries, isSkipped? }` lists and answers `{ removed, unsummarised }`; `addSummary` answers `undefined` when the turns are gone or already
covered; `turnsPastLimits`, `storedTurnBytes`, `storedSummaryBytes` and `isReadableTurn` of `@agboss/core/stores` decide it.
