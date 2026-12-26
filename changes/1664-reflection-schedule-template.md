---
section: Added
issue: 1664
---

**`@Schedule` in `agboss generate workflow --template reflection`** (#1664): the reflection workflow generator now also writes `<workflow>.schedule.ts` (daily UTC cron) and wires it into `@Application({ schedules })`.

No migration.
