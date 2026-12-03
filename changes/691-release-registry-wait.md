---
section: Fixed
issue: 691
---

**The release waits up to 15 minutes for npm to list a version it just published** (#691): the check that the registry serves what was packed gave up after 5 minutes, but npm took about 10 minutes to list `@agboss/core@0.1.1` after accepting it, so a successful publish ended as a red run. No migration.
