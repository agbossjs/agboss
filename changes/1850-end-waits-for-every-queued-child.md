---
section: Fixed
issue: 1850
---

**The end of a run waits for every queued child** (#1850): in some workflows a cancelled or failed run was finished while
a queued child still ran on another instance. It now goes on once every queued child has ended, or once
the lease of a lost worker's child expired. No migration.
