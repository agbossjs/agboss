---
section: Breaking
issue: 1336
---

**A tree's marks have a row of their own, `agboss_tree_fences`** (#1336, ADR-0037): the cancel mark, the stop, the external pause and its fence moved off the lease row, and the row carries `erased_at` (irreversible; every write of the tree is refused with the new `ExecutionError.Erased` (`execution.erased`) — no hand-over, no cancel, no `.onError` — an undo's and a call's ending too) and the framework hold's columns from the start. No lease operation writes it, so a root's renewal never meets a fence check, and a tree cancelled before its first acquire has no seed lease row. In-memory and SQLite stores; the PostgreSQL and MongoDB stores follow. Breaking: the SQLite schema is version 101, and a file of 0.1.1 is refused (`StoreError.SchemaMissing`) and must be recreated; no stored data is migrated. For the Upgrade Guide.
