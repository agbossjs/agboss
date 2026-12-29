---
section: Fixed
issue: 1661
---

**Two runs of one thread no longer lose or break its memory, and a failing `afterAttempt` hook of a metamorphic variant is reported** (#1661). A
compaction beside another run failed with a raw `ZodError` once the other had removed the turns, or stored the same summary twice: the second
summary is now dropped. A compaction no longer passes a turn that is still running, paused or queued, whose answer was then never remembered
(it goes on without it once 20 finished turns wait behind it, or the thread reaches its `keptHistory`). `agboss eval run --metamorphic` fails a variant whose
`afterAttempt` hook threw (`eval.attempt-hook-failed`), as a case's own run does. `fromTurn` and `toTurn` of `result.compacted` count the turns the thread still holds.
