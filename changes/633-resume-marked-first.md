---
section: Fixed
issue: 633
---

**The recovery sweep leaves an answered execution to its resume from the start** (#633): a resume read the execution before
it told the sweep of its own instance to leave it alone, so a sweep in between could take it: the resume waited for that
lease, and observers were told of a recovery. It now says so first.
