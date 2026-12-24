---
section: Added
issue: 1615
---

**`@Schedule` declares a recurring start of a workflow** (#1615): a class listed in `@Application({ schedules })` with a five-field `cron` in a `timeZone`, or an interval `every`, and the `start` it runs. It takes a constant `input`, a read-only `buildInput(tick)` method, or a start that takes `ScheduleTickDto`; a working `calendar` with `whenNonWorking` and `calendarSearchWindow` (`days(366)`) and `maxCalendarProbes` (1,000 per evaluation); and its overlap and misfire policies. The assembly refuses a cron no date can match, a missing time zone, an input its start does not take and more (`[schedule.*]`), a profile changes a schedule by name in the `schedules` shelf, and `agboss describe` lists each one with its next three firings. There is no scheduler yet: an application with an enabled schedule refuses to start and names it, `enabled: false` lets it start.
