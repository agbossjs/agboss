---
section: Fixed
issue: 1865
---

**A root of `app.enqueue` begins at once in the process that queued it** (#1865): on SQLite, and on any store with neither `watchQueued` nor `notifyWorkAvailable`, it waited for the worker's next sweep, up to 30 s. The process now wakes its own root workers after the row's commit, whatever the store offers; a call answered with a root that is still queued wakes them too, and so does a schedule's slot. The store's watch and notification stay for the roots other processes queue.

**A claim no longer runs inside the call that queued the work** (#1865): a root or a child queued in the worker's process was claimed in the asynchronous context of that call, so a root of another tenant, taken by the same look, could show up under its trace. Claims now run in the context the workers started in.

**A stop waits for a claim that is under way** (#1865): the root or child it takes goes back to the queue at once, never begun. It was begun after the stop, or stayed claimed until a later sweep.

**A dry run runs every child in its own process** (#1865): a child with `placement: AnyWorker`, `OtherWorker` or `IsolatedWorker` too. It was queued in the dry run's own memory, which an isolated worker's process and a claim that was already under way could not see, so `app.simulate` could wait for it without end.
