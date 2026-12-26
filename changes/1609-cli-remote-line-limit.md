---
section: Fixed
issue: 1609
---

**The CLI's line limit on a control plane's stream holds for every line** (#1609): a line longer
than the limit that arrived whole in one chunk, or in the last bytes of the stream, is now refused
with `LineTooLongError`; an oversized token read from standard input is no longer cut short of the
limit. No migration.
