---
section: Fixed
issue: 1609
---

**A lift of a held tree after its missing-input ask expired is told by the status history's order, not by two clocks** (#1571): the ask kept its key when the operator's lift was stamped before the expiry by a slower clock, so the tree was held again and the operator had to lift twice. The ask now keeps the thread's newest operator lift when it opens (`@agboss/ask-lift-seq/<stepKey>` among the tree's keys, removed with the tree) and a lift counts when its status-history `seq` is above that one and above the newest hold's. An ask opened before this fix, or a history pruned whole since, is told by the times as before. No store contract changes, no migration.
