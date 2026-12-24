---
section: Fixed
issue: 1865
---

**A root of `app.enqueue` begins at once in the process that queued it** (#1865): on SQLite, and on any store with neither `watchQueued` nor `notifyWorkAvailable`, it waited for the worker's next sweep, up to 30 s. The process now wakes its own root workers after the row's commit, whatever the store offers; a call answered with a root that is still queued wakes them too, and so does a schedule's slot. The store's watch and notification stay for the roots other processes queue.
