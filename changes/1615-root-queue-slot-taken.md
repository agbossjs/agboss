---
section: Changed
issue: 1615
---

**The root queue answers `slot-taken` for a schedule slot it already holds** (#1615): `RootExecutionQueueRepository.enqueue` of a root whose `scheduleSlotKey` another root has, in any state, returns `{ kind: "slot-taken", executionId }` and writes nothing. The id is that root's when it belongs to the same tenant and `undefined` when it does not; its row and its payload are never handed over. When the root was erased, the answer is `erased`: an erasure keeps the row of a slot as a marker with neither payload, owner nor thread, so the slot is not fired again, and the sweep of the ended rows removes it. A store of your own does the same in `eraseData` and in `deleteExpiredBefore`; the contract proves it. A store of your own needs a unique, nullable index on the slot key and maps its violation to this answer; the root queue contract of `storeConformance` proves it.
