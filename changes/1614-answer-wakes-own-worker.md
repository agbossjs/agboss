---
section: Fixed
issue: 1614
---

**An answer recorded by `app.enqueueResume` is continued at once where it was recorded** (#1614): an instance that also runs the
background (`ExecutionRole.All`, `Worker`) continues the execution in process, under its lease and within its free step slots (a burst of
answers starts no more executions than slots are free; the sweeps take the rest, one batch every 30 s),
instead of at its next recovery sweep. An answer recorded on an `Ingress` or `Api` instance is still continued by a
worker's sweep. Taking such an answer is no longer logged as the warning `execution.recovered`: it stays for an execution
whose holder was lost.
