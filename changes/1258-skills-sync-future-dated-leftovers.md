---
section: Fixed
issue: 1258
---

**A skills-sync temporary folder dated in the future is swept, and the Wiki says what a live owner is** (#1258): a check killed while its clock ran ahead left `.agents/.agboss-skills-<skill>-<random>` or `.agents/.agboss-skills-lock-new-<random>` dated ahead, and both sweeps compare `now - mtime` with a bound, so a negative age was kept until the wall clock caught up. A leftover dated more than a minute ahead (the sync holds the lock, so no other check is mid-write) is now removed at once, under the same rule that keeps one holding the project's own files; a `-lock-new-` folder dated that far ahead is dated now on first sight and ages out like any other. Wiki → CLI no longer says a live owner on this host is never taken because of a date: one whose recorded start does not fit (a clock stepped under the holder, or a reused pid) is taken after `staleMs` of watching with no renewal. No migration.
