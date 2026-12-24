---
section: Added
issue: 1615
---

**`ScheduleRepository`, the store of an application's schedules** (#1615): one row per `@Schedule` and a ledger of the slots that fired, in memory or in the application's SQLite file (`SqliteScheduleRepository`; three new tables, no schema stamp change). One instance at a time evaluates a schedule, a slot is reserved before its execution is enqueued so that a crash in between is finished and not repeated, an older build never overwrites a newer one's schedules, and a tenant's erasure ends its schedules for good. A store package proves its own with `storeConformance({ schedule })`.
