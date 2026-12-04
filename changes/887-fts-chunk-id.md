---
section: Changed
issue: 887
---

**`SqliteFtsRagSource` gives every passage an `id`, `<source>#<chunkIndex>`** (#887, decision 87): the chunk's index in its document from 0, kept in the index (`FTS_SCHEMA_VERSION` 2 → 3; an index of version 2 is derived data and is rebuilt on its next retrieval, never migrated) and not dependent on SQLite's row id — so an eval case's `requiredDocIds` / `forbiddenDocIds` work on the built-in source as it is. `RagCallRecord.turnIndex` is documented: the index of the current turn relative to the `history[]` window the judge or agent is handed.
