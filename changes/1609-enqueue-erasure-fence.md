---
section: Security
issue: 1609
---

**A queued root's thread, record and build stamp never outlive its erasure** (#1609, review 0.1.4 I-3): an ingress (or the worker that claimed the row) frozen between the queue's commit and its bookkeeping wrote the thread, the `queued` record and the `agboss_execution_builds` row after `app.eraseData` of the owner, thread or tenant had completed — the erased owner's thread and the masked start line came back. These writes now refuse a tree whose fence is erased, checked first in each write's own transaction, so the root is refused with `ExecutionError.Erased` and nothing of it is kept. For store authors (`@agboss/core/stores`): `NewThread.rootExecutionId` is new — `createThread` with it refuses with `ExecutionError.Erased` (`erasedWriteOf`) when that tree's `erased_at` is set; `ExecutionRecordRepository.appendIfRunAbsent` refuses the same for the tree `turn.runId` names; `BuildStore.stampExecution` for its `rootExecutionId` — each check in the transaction of the write. The erasure contract (`erasureContract`) holds them as three more late writers.
