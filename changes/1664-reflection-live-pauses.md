---
section: Added
issue: 1664
---

**The reflection rollups count a pause while it waits** (#1664): `pausesOpened` counts it in the hour it was asked and `pausesClosed` in the
hour it closed, so their difference over a window is what waits now. `stalledPauseRuns` counts its run, once, in the hour it was asked, when it waited longer than its
reminder or, without a reminder, than `Reflection.periodic({ stalledPauseAfter })` (default `hours(24)`), and `pauseCohortRuns` the runs that is a part of: those that asked a pause in the hour and those that ended in it with none asked. Each is counted exactly once: the
end of the run repeats what a crash or a store that was down lost. A threshold that is no duration is refused (`reflection.invalid-duration`).
A `ReflectionRollupRepository` of your own takes more values of `runPhase`: `pause-opened:<name>`, `pause-cohort:<hour>`, `pause-stalled:run` and
`pause-closed:<name>`, at most 80 characters; the row of such a phase is kept as long as its counter.
