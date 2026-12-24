---
section: Fixed
issue: 1689
---

**An `app.enqueue` that stood still until its root had run and was no longer kept says so** (#1689). It rejects with
`ExecutionError.AlreadyTerminal` and `details.wasAccepted`: the root was accepted, and a repeat could be a second execution. When
nobody knows what became of the accepted root, it is `StoreError.OutcomeUnknown` with the same `details.wasAccepted`. A queue row
whose tree is over for good is claimed once and ends `failed`, instead of being put back and claimed again without end; the
log says why (`root-queue.ended-unrun`), and its business key stays used. An `enqueue` refused before its row is saved closes the id it claimed, so the row of that id goes with a later sweep.
