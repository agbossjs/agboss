---
section: Fixed
issue: 1666
---

**An execution that ended before its first state checkpoint no longer leaves an unreadable history record** (#1666): a root
cancelled, stopped or failed before its first checkpoint (or whose checkpoint could not be read, #1401) was kept with
`input: undefined`, which every JSON-backed store (SQLite, MongoDB, PostgreSQL) drops, so every read of it — by id, by
thread, by query, and the payload compaction — failed with `StoreError.UnreadableRecord … input missing`. The record is
now written with `input: null`, as a running execution's header is, the in-memory store keeps the same `null`, and the
reader takes a missing `input` as `null`, so records 0.1.3 already wrote read again with no migration. The execution
history contract (`@agboss/core/testing/contracts`) now saves and reads back an ended record with `input: null` on
every store.
