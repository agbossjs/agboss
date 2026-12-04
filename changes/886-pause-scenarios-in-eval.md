---
section: Added
issue: 886
---

**An eval case scripts what a pause does besides an answer** (#886): a turn's `pauses` take `passTime("25h")` — the case's business clock jumps, the deadline that passes is expired by the workflow's own `onExpired` (or fails the step with `StepError.PauseExpired`, the run's `error`), a reminder falls due — and `reassignPause(Target, { assignees?, to?, channel?, timeout?, reason?, actor? })`, which moves the open pause as `app.reassignPause` does. No real time passes: an attempt whose case names `given.now` or scripts time runs on a virtual business clock of its own (leases, rate limits and timeouts stay on the runtime's). `given: { now }` is now allowed on a workflow suite's cases (the boundaries of `given` stay a node suite's). The pause timers and a tree's expiry read the business clock. Added to `@agboss/core/eval`: `passTime`, `reassignPause`, the types `EvalPauseStep`, `EvalPassTime`, `EvalReassign`, `EvalReassignOptions`. The steps are part of the case's protected surface and `caseHash`.
