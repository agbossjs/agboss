---
section: Fixed
issue: 1472
---

**`erasureContract` fits a store set without pauses or history, and plants the columns it missed** (#1472): the plan plants a history record's canaries only when the set has an `executionHistory` store, so a set with none (Redis) no longer fails "planted through the API and not in any raw row"; the actor's anonymisation case and the sole-assignee case skip, visibly, when the set has no pause store (and no history store for the first). The plan now plants a feedback entry and an anomaly mark on the history record and an `externalRef` on the pause (through `markSent`), so `agboss_execution_history.feedback`, `.anomalies` and `agboss_pauses.externalRef` are no longer unplanted.
