---
section: Fixed
issue: 1923
---

**A stored run and a history record with a tool call that gave no output can be read** (#1923): such a call, for example one that
failed or was declined, has no `output` in its stored record, and the reader refused the whole record with
`StoreError.UnreadableRecord`. So a run that had to wait after a failed call failed instead, and the history could not be read.
The call is now read with `output: undefined`. Records stored before are read too; no migration.
