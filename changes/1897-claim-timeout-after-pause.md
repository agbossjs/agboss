---
section: Fixed
issue: 1897
---

**A child for another worker has its full claim timeout again after a pause** (#1897): with `ChildPlacement.OtherWorker` a parent
that came back from `app.unpause`, `app.liftHold` or a takeover counted the time before it as waiting, and could fail its step with
`StepError.ChildWorkerUnavailable` at once. `childClaimTimeout` now counts from the start of the parent's wait,
or from the moment a child whose worker was lost is queued again. The execution's `deadline` now ends the wait for
a claim too, for a queued child of any placement, with `LimitError.Deadline`; before, a wait that had begun went on past it.
A child given up after a worker had begun it now fails its parent's step with `StepError.Child`, whose cause is
`StepError.ChildWorkerUnavailable`, or `LimitError.Deadline` when that came first; a child no worker ever ran fails it with `StepError.ChildWorkerUnavailable` as before.
