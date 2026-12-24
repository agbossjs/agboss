---
section: Fixed
issue: 1471
---

**An erasure takes a tree that never had a thread, and one tree that fails no longer hides the others** (#1471): a start
that was refused after its execution id was claimed (an exhausted budget), or whose process died before its thread was
created, leaves a tree with a claimed id and no thread. `app.eraseData` for its owner or its tenant now erases it like any
other: its fence row gets `erased_at`, a late start under that id is refused, and the report counts it in `trees.total` and
not in `trees.cancelled`.

- A tree that cannot be cancelled, read or marked keeps no other tree from its turn. The request then fails with
  `erasure.trees-failed`, which names every such execution (`executionIds`; `agboss erase`: `erase.trees-failed`, exit 4).
  It is never reported as done: nothing is erased, its block stays, `app.erasureStatus` names the executions and the
  recovery sweep tries again. `abandonUndo` erases them with their undo unknown.
- A request that is still unfinished because of such a tree is finished by the recovery sweep after the upgrade.
