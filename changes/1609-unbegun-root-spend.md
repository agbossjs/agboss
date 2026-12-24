---
section: Fixed
issue: 1609
---

**What a queued root spends before its first checkpoint is kept when it is begun again** (#1609, review 0.1.4 F7): a memory compaction that is due runs there and is a paid model call. When a store did not answer after it, or the worker died, the root was begun again with `costUsd` 0: the budgets held the payment, the record did not. Each such payment is now written to the ledger and then to the root's `running` record at once, as the whole amount so far; the next try starts from it (`memory:earlier-tries` in its costs) and does not count it in the budgets again. A summary whose own write was lost is paid for twice, and both payments are counted. A root refused or failed at its next try keeps what it spent. An amount that could not be written is a warning that names it (`root-queue.spend-not-recorded`). No migration.
