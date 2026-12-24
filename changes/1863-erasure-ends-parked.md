---
section: Fixed
issue: 1863
---

**An erasure ends an execution that `app.pause` parked itself, and does not leave it to the recovery sweep** (#1863). With
`abandonUndo` the request could reach the end of its `undoDrainTimeout` before the sweep's next look, and so gave up an undo
that nobody had started. The request now runs that undo at once, as `app.cancel` does, and `abandonUndo` gives it up only when it
was tried and did not end in time; the report names it. An undo that hangs no longer holds up the cancel of the other executions
of the request. An A2A `CancelTask` of a parked execution ends it at once too. An execution whose workflow
the instance does not have is never ended by its erasure or by an A2A `CancelTask`, for that instance knows none of its undos: the
request is blocked by the undo, also for an execution that waits for a person's answer. No migration.
