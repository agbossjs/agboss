---
section: Fixed
issue: 1855
---

**`app.enqueue` refuses a thread id of another workflow at the door** (#1855): the id of a thread that belongs to another workflow of the application was accepted, and the root failed only in the worker. The call is now refused with the error `app.execute` gives, `ExecutionError.UnknownThread` (`ExecutionError.ThreadOwnerMismatch` where the store compares the owner first, as SQLite does), and no root runs: without an `idempotencyKey` nothing is queued; with an `idempotencyKey` the key is free again for another thread. A worker that claims such a root ends it `failed` and runs no step, as it does for another owner's thread. `app.cancel` and `app.stop` were refused already. No refusal names an owner or a workflow. A swept thread is made again only for its own workflow: asked for by another one, it stays swept. **For a store of your own:** `ExecutionRecordRepository.createThread` compares the workflow, too, before it makes a swept thread again; the contract suite has a new case for it. No other migration.
