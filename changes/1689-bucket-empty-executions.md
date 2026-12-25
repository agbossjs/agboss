---
section: Fixed
issue: 1689
---

**An S3 bucket no longer grows by two small objects for each execution that kept no file** (#1689). In a workflow whose files are
kept for ever (`@FilePolicy({ ttl: Ttl.Forever })`) they stayed for good. The file sweep now removes them a day after the
execution ended. Objects that an earlier version left are not removed by it: they lie below `completed/` and `completion/` of
the driver's prefix.
