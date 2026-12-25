---
section: Fixed
issue: 1341
---

**A run waits for the `onInterrupted` cleanups of its steps** (#1341): `app.cancel`, `app.stop` and `app.pause` could
resolve the run, and release its lease, while a cleanup still ran. The end of a run now waits for them, up to
`executionLimits.shutdownTimeout`; a step that ignores its abort can be waited for twice as long. A lost lease is never
held up by it, and at an instance's stop past its timeout they are not waited for. The cleanups of every step are
bounded by it and their failures told, those of a branch of a join too.

The cleanups also run when a step answers its abort with an error of its own, such as the `AbortError` of
`node:timers/promises`, and on a timeout of a tool call or of an action, told `InterruptReason.TimedOut`: before, they
did not run in these cases. No migration.
