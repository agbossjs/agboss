---
section: Fixed
issue: 1893
---

**A held execution's lease is no longer taken at every tick** (#1893): while an execution was held by the framework, every instance took and released its lease every 7.5 seconds, only to see that the hold's notice was told already: a new fencing token, writes to the lease store and an audit row each time, until the lift. An instance now takes it once for each hold and stage, and again only for a notice that failed or that another instance was telling at that moment. No migration.
