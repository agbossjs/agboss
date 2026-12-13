---
section: Added
issue: 1555
---

**A SQLite child queue wakes its waiting workers across processes** (#1555): instances on one SQLite
file learned of a child queued — or queued again — by another process only at their next sweep
(30 s), so the timing of a takeover depended on the poll interval. `SqliteChildExecutionQueueRepository`
now implements `watchQueued`: it reads the file's `PRAGMA data_version` every 100 ms and wakes the
claimers when another connection committed and a child is queued, so the child is claimed within a
fraction of a second. The wake-up is a hint: it is fail-closed (a look that fails is made again, a
missed wake-up delays a child and never loses or duplicates it, the sweep still claims everything),
an idle file costs one counter read per period and the in-memory database polls nothing. No
migration; `StoreCapability.WatchQueued` is declared by the SQLite store in the contract suite.
