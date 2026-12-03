---
section: Fixed
issue: 1230
---

**A stored value of the wrong type is `StoreError.UnreadableRecord`, as a stored text that is no JSON is** (#1230):
JSON that is `null`, a number, a text or a list where the record is an object (an a2a task's status, a direct
message's reply, a pause, a pause notice mailbox, an audit event, an outbound call record, a business key's facts, an
a2a file's metadata, index entry, completion and expiry, a turn's route and steps, a turn's or a summary's text), a
column of the wrong type (a BLOB where text is kept) and an execution tree value nested more than 512 levels deep failed
with a raw `ZodError`, `TypeError` or `RangeError` at the core SQLite, turn store and file stores. They now fail with
`StoreError.UnreadableRecord` (`store.unreadable-record`), naming the record, its ids and the failing field paths, never a
value. A stored fenced-effect step that is not a step is the same error (it was a `TypeError`). `parsedStoredJson` takes
an optional `schema`, and `readStoredValue` and `MAX_STORED_JSON_DEPTH` are exported from `@agboss/core/stores` for the
store packages. No migration.
