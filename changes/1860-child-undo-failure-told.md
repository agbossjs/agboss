---
section: Fixed
issue: 1860
---

**A child workflow's undo that fails after a cancel fails the execution** (#1860): `app.execute` resolved `cancelled` with no
error although a step of the child was not undone. It now rejects with `ExecutionError.CompensationFailed`, as for a
root's own undo: `failures` names the step, its undo action and what it threw, once, whether the child ran in this process or on
another instance. **Migration**: a caller that takes `cancelled` as "everything is undone" also handles
`execution.compensation-failed` for a tree with child workflows.
