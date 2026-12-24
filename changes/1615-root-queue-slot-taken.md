---
section: Changed
issue: 1615
---

**The root queue answers `slot-taken` for a schedule slot it already holds** (#1615): `RootExecutionQueueRepository.enqueue` of a root whose `scheduleSlotKey` another root has, in any state, returns `{ kind: "slot-taken", row }` with that root and writes nothing. A store of your own needs a unique, nullable index on the slot key and maps its violation to this answer; the root queue contract of `storeConformance` proves it.
