---
section: Added
issue: 1615
---

**The worker instances fire the schedules** (#1615): every 5 seconds an instance claims what is due, reserves the slot with the id of its execution, puts it in the root queue under the slot's key and writes it down, so one slot starts one execution whatever crashes in between. The overlap and misfire policies apply, one execution at most is started after an outage of any length, and slots that start nothing are counted by reason in `schedule.slots-skipped`. A queued root of a slot that is cancelled before it starts keeps its row, without its payload, until the retention: `RootExecutionQueueRepository.withdrawQueued…` leaves it `Cancelled`, and its slot stays taken. `deleteExpiredBefore(cutoff, kept)` leaves the rows of the roots it is given, those of `ScheduleRepository.findReservedRoots()`; the root queue and schedule contracts of `storeConformance` prove both. A `buildInput` that is a property and not a method refuses the start.
