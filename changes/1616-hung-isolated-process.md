---
section: Fixed
issue: 1616
---

**The process of an `IsolatedWorker` child that hangs is ended and replaced** (#1616): an instance started no second process while the first
one lived, so a process that hung stopped its tree on a single instance for ever. It is now ended with everything it started, once its child's
lease is lost, once it takes longer than `isolatedWorker: { startTimeout }` (new, default one minute) to claim its child, or when it does not
exit after its child; the log says why (`isolated-worker.ended-hung`). Each process now leads a process group of its own.
