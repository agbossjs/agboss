---
section: Fixed
issue: 1934
---

**A worker that runs queued children forgets their undo entries once each child ends** (#1934):
`CompensationRegistry` now tracks active root passes (`enterRoot`) and drops a queued child's
mirrored entries, writers, and sequence when its worker finishes and no root pass runs on the same
instance. When the root's pass runs on the same instance, entries stay until that pass ends.
