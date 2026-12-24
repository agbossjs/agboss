---
section: Fixed
issue: 1614
---

**A build's snapshot is stored for as long as its queued work needs it** (#1614, #1465): `app.enqueue` makes sure, once the root is in the queue
and before it answers, that the resume snapshot the root names is stored; so does a replay of a root that
still waits, and a worker that stalled and then queues a child. A worker whose liveness row was not renewed for half its
`livenessTtl` checks at its next beat. If the check fails, the root stays accepted and the log says so (`root-queue.snapshot-unsaved`).
An `Ingress` instance makes one more call to the store for each root it accepts. **A build store of your own needs the new
`BuildStore.ensureSnapshot`**: it saves the snapshot if it is absent and waits for a sweep in progress. `storeConformance` checks it, and with
`snapshotSweep` of the `erasure` target's world also a root queued while a sweep is held open; a world that cannot hold one says why.
