---
section: Fixed
issue: 1689
---

**Two kinds of fence rows no longer grow with traffic** (#1689). A redelivered webhook — an `app.enqueue` that a business key
replays or refuses, after an erasure too — closes the id it had claimed for its new root, so that id's `agboss_tree_fences` row goes with the
retention sweep; the id itself stays (an id is never handed out twice). And the tombstone of a swept thread with an owner no
longer counts as data of its last tree, so that row goes too; `eraseData` finds the tombstone by its own keys, as before.
**For store authors:** `ExecutionLeaseRepository.closeUnusedExecutionId` (optional; a store that collects fence rows must have it).
