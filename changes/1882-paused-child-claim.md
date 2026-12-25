---
section: Fixed
issue: 1882
---

**A queued child of a paused execution starts nothing** (#1882). A child with `ChildPlacement.AnyWorker` or `IsolatedWorker` that
was still in the queue when `app.pause` was called was claimed all the same, and its worker looked at the pause only 10 seconds
later: the child ran steps, or all of itself, on an execution an operator had stopped. The worker now reads the marks of the
execution after it holds the child's lease and before the first step. Paused, or held by the framework: nothing runs until
`app.unpause` or `app.liftHold`, then the child runs once. Cancelled or stopped: nothing runs, and the execution ends as such.
Marks that cannot be read start nothing either. With an `AfterStep` pause or stop the waiting parent no longer waits for a child
nobody runs, so the call of `app.execute` answers. The loss of a worker is recorded as a takeover whoever finds it first, its parent or the next worker. With the leases
on a cluster beside the database, a take that lost a race between the two may wait up to one lease length. It costs one read of the lease store per claimed child. No migration.
