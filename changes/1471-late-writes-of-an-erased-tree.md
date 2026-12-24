---
section: Fixed
issue: 1471
---

**Nothing a slow start or a stalled instance writes after an erasure is kept** (#1471): an erased tree's record, the thread
it was started for, a summary it wrote of its thread, its paused run and a follow-up message of its A2A task are refused with
`ExecutionError.Erased`. The store looks at the tree's `erased_at` inside the write, in one transaction with it, on both
stores of the core. `app.execute` of an erased tree rejects with that error; a follow-up of an erased task gets "task not
found".

- **For a store author**: `ExecutionRecordRepository.append` and `addSummary` (with the new `NewSummary.rootExecutionId`),
  `PausedExecutionRepository.save` and `A2ATaskRepository.saveMessageIfAbsent` check the tree as `createThread` and
  `appendIfRunAbsent` do. `erasureContract` has a refused case and a race case for each.
- `trees.cancelled` of the erasure report says what it counts: the trees that had begun and were not erased before, whether
  they still ran or were over. `agboss erase` prints it as "cancelled or already over", no longer "cancelled live".
