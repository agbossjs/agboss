---
section: Fixed
issue: 1609
---

**A lift of a held tree after its missing-input ask expired is told by the lift itself, not by two clocks** (#1571, #1609): the ask kept its key when the operator's lift was stamped before the expiry by a slower clock, so the tree was held again and the operator had to lift twice. An operator's lift now marks every pause of the tree that had closed unanswered (`@agboss/ask-lifted/<pauseId>` among the tree's keys, removed with the tree), and a marked ask is asked again under its next key; the status history is not read, so pruning it hides no lift. The hold policy's automatic lift marks nothing. No store contract changes, no migration; a tree whose ask expired and that was lifted before this version, but not visited since, is held once more and needs one more lift.
