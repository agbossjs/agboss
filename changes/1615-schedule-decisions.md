---
section: Added
issue: 1615
---

**Schedules after a rollback, a pause and an erasure** (#1615): when the newest build has no live worker left, the highest one that has takes its schedules back with its own definitions, logs `schedule.build-rollback-takeover` and marks the row (`takeover`); a resumed schedule passes over what came due during the pause unless a catch-up is asked for; a reserved slot is given up only by name, after its execution was cancelled, and is settled whatever became of its schedule since; the slots that had come when a deployment changed, stopped or moved the schedule are evaluated, or named and counted in the warning `schedule.slot-dropped`, by the cadence they came under; and a tenant whose data was erased gets no schedule again, by a new declaration, a move or a resume, until `ScheduleRepository.readmitTenant`. `scheduleContract` and `erasureContract` have the cases for a store of your own.
