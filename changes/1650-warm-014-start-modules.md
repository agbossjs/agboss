---
section: Fixed
issue: 1650
---

**The first test of a new project no longer spends its five seconds on loading the framework**
(#1650): `warmExecution()` now preloads the lazy core modules reached during test setup and the
first execution (including the 16 added since #1698), so a cold test body loads none. No migration.
