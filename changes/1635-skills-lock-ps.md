---
section: Fixed
issue: 1635
---

**The CLI's skills lock no longer spawns `ps` at every 25 ms poll while it waits** (#1635): within one wait it asks `ps`
about a live holder's start at most once a second (its `etime` counts whole seconds), so a 12 s wait spawns about a dozen
processes instead of 480. Whether the holder's pid is alive is still checked at every poll, so a dead holder is taken at
once as before.
