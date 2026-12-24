---
section: Fixed
issue: 1399
---

**A cancel ends the wait before a retry at once** (#1399, review 0.1.4). A model call that waited for its next attempt
(a backoff, a `Retry-After` of any length) held a cancel until the wait was over, by the call's own signal and by
`app.cancel`. Now it fails at once with what it was aborted with, and no attempt is made. A cancelled execution no
longer asks a fallback either: the OpenAI client calls a request that was given up a broken connection, which failed
over and paid for an answer nobody waited for.
