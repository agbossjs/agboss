---
section: Added
issue: 1615
---

**The rules of a schedule's row for a store of your own** (#1615): `@agboss/core/stores` exports the pure functions the in-memory and SQLite stores of the schedules run — `declareSchedulesStep`, `claimSchedulesStep`, `reserveScheduleStep`, `commitScheduleStep`, `giveUpScheduleStep`, `holdScheduleStep`, `pauseScheduleStep`, `resumeScheduleStep`, `erasedScheduleRow`, `isScheduleClaimable`, `isScheduleWaiting` — with the types `ScheduleRow`, `ScheduleTables`, `ScheduleDeclarer` and `FiredSlot`. A store locks and reads its rows, runs the step and writes what it saved, so that one text decides whether a slot fires on every database.
