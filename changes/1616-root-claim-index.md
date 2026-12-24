---
section: Fixed
issue: 1616
---

**The claim of a root no longer reads the whole backlog on SQLite** (#1616): the longest waiting root is the first entry of an index in the
order of the claim. With 100,000 roots queued a claim takes 0.2 ms where it took 124 ms. The order is the same, and an existing file gets
the index when it is opened.
