---
section: Added
issue: 1472
---

**`erasureContract` fails on an undeclared collection or column; `dataMapContract` takes `{ collections }`** (#1472, decision 150): a new case reads the raw rows before and after an erasure and an actor's anonymisation and fails on any collection or column no store's data map declares — on a backend with no column catalog the proof now comes from the documents the stores wrote, with no new SPI. `DataMapTarget` is `{ schema }` (catalog backends, tables and columns 1 to 1) or `{ collections }` (MongoDB: collection names 1 to 1). A world's `rawRows()` leaves out the schema-version table.
