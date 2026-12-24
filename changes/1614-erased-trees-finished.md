---
section: Fixed
issue: 1614
---

**The sweeps erase what an older instance's erasure left** (#1614, #1613, #1471): an instance of 0.1.3 does not know the root queue and the
execution streams. **Run no `app.eraseData` during a rollout from 0.1.3**, until its last instance has stopped. If one ran all the same, the
retention sweeps of this release erase the queued roots and the streams of every tree already marked erased, whatever their retention, and the
process is warned with the number of rows and the table (`AGBOSS_ERASURE_FINISHED`). `storeConformance` checks it on the stores of the set's
`erasure` target (`rows of erased trees (<name>)`): `deleteExpiredBefore` of a `RootExecutionQueueRepository` and `deleteExpired` of an
`ExecutionStreamRepository` of your own do the same.

On SQLite the erased text also has to leave the write-ahead log. When a reader holds the log during an erasure or a sweep, or the process is
killed before the log is emptied, the next retention sweep of any instance empties it, or the next start of a process on the file.

`erasureContract` checks one more rule of an owner's erasure, for each collection that has an owner and a thread key: a row that names no owner
in a thread the owner holds is erased, and a row in that thread that names another owner stays. The history of another
owner's execution in the thread stays as well.
