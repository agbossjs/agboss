---
section: Fixed
issue: 1615
---

**A `@Schedule`'s `buildInput` and a dynamic `@WorkingCalendar`'s methods run under the read-only
effect guard** (#1615): `declared-schedule.ts` previously invoked `buildInput(tick)` and the
calendar's `resolveSchedule` / `addWorkingTime` directly without entering `inComponent(...,
"read-only", ...)`, so a guarded write or outbound call slipped past the ADR-0041 runtime guard.
Both now run inside the read-only guard and refuse writing or outbound calls with
`IdempotencyError.UnprotectedWrite`. No migration.
