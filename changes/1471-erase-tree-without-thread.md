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
  `erasure.trees-failed`, which names the request (`jobId`) and every such execution (`executionIds`; `agboss erase`:
  `erase.trees-failed`, exit 4). It is never reported as done: no store erases, its block stays, `app.erasureStatus` names
  the executions in `unfinishedUndo`, and the same request can be made again at once; the recovery sweep tries again too.
- A cancel that failed is asked for again until `undoDrainTimeout`, with `abandonUndo` too: one lost store call neither
  fails the request nor gives up a live undo. After it, `abandonUndo` erases an execution that could not be cancelled or
  read with its undo unknown. It does not go past one that cannot be marked.
- The recovery sweep, which finishes a request made on an `Ingress` instance or left by one that died, gives an undo the
  request's own `undoDrainTimeout` (30 s when it names none) before `abandonUndo` gives it up. It gave none.
- An instance keeps a request however long its undos take: an `undoDrainTimeout` above a minute works.
- An execution that another erasure marks while it is being cancelled is not a failure.
- A request that is still unfinished because of such a tree is finished by the recovery sweep after the upgrade.
