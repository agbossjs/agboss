---
section: Fixed
issue: 1650
---

**The first test of a cold vitest file no longer pays the core's lazy loads inside its own 5 s**
(#1650): under `agbossVitest()` the first `app.execute` of a file loaded about a hundred and fifty
modules through vite (0.4 s on a developer machine, over 5 s on a loaded CI runner, where a generated
project's first test timed out). The preset now sets `env.AGBOSS_WARM_EXECUTION` and
`@agboss/core/testing/setup` loads those modules before the first test starts, so the test body loads
none. The work is moved, not removed: a file that never executes pays it too (`env: { AGBOSS_WARM_EXECUTION:
"0" }` turns it off). No migration.
