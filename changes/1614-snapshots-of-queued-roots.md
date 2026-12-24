---
section: Fixed
issue: 1614
---

**The snapshot a queued execution needs is kept** (#1614, #1465): the sweep of the resume snapshots now keeps the ones that queued or
claimed roots and children name, in the in-memory and SQLite stores, also when no instance of the build that queued them is alive. A later
build that can start such a root claims it. A worker that keeps finding queued roots its build may not start says so in the log
(`root-queue.build-blocked`: how many, and how long the oldest has waited). `storeConformance` checks what the sweep keeps on the stores of
the set's `erasure` target (`snapshots of queued work (<name>)`): a store of your own whose `sweepSnapshots` reads no queue fails it.

**Upgrading from 0.1.3:** a 0.1.3 process does not know these queues. After a rollback to 0.1.3, or with an `Ingress` of this release beside
0.1.3 workers, waiting roots may stay unclaimed by a later build (`root-queue.build-blocked` reports them). Start one instance of the build
that queued them, in any role: they can be claimed again.
