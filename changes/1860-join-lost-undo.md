---
section: Fixed
issue: 1860
---

**A child cut short by its sibling, whose undo fails, fails the join** (#1860): when a branch of a parallel launch failed, or a quorum was
reached, while a child workflow beside it was running, a failed undo of that child was dropped: the join went on to its
`.onError(…)`, or past the quorum, and nothing said that a step was not undone. The join now fails with
`ExecutionError.CompensationFailed`, which no `.onError` takes, as when the undo of its own branches fails. **Migration**: a
caller of a workflow with child workflows in a parallel launch also handles `execution.compensation-failed`.
