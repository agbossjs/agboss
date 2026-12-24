---
section: Fixed
issue: 1876
---

**An ended tree keeps its lease and its record while one of its pauses is open** (#1876). An execution can end while a pause stays open: its
instance died, or a store failed, before the cleanup. The recovery sweep closes that pause later and needs both rows for it, so the retention
sweep now leaves them until it is closed, and removes them at a later look. A call that waits for a lease that was removed, such as `app.resume`
of an execution that ended long ago, rejects at once with `ExecutionError.AlreadyTerminal`; it used to wait without end. **For store authors:**
`ExecutionLeaseRepository.isLeaseRemoved` is new. A store that implements `deleteEndedTreeMetadataBefore` needs it, and
`endedTreeMetadataContract` asks for it.
