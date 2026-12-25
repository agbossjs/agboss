---
section: Added
issue: 1664
---

**An execution's record names the visit that ended it** (#1664): `ExecutionHistoryRecord.failedStep` is `{ nodeId, visitNumber }` for a run a
failure ended. It is in the record's JSON, so no store changes its tables, a record saved before has none, and
a payload compaction keeps it. The reflection rollups that a restart repeats from the history now count the error at that node.

**A restart leaves the runs that ended just now to their own instance** (#1664): `Reflection.periodic({ repeatAfter })`, default `minutes(10)`,
from `ms(0)` to `hours(24)` (`reflection.invalid-duration`).
