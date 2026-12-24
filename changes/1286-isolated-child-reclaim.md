---
section: Fixed
issue: 1286
---

**A tree of `IsolatedWorker` children goes on when a process below the first level dies** (#1286): only the process
that waits for a child notices that its worker is gone, and a process started for a child ignored it, so the tree waited for ever. It now puts
that child back in the queue once its lease ran out, and a live instance starts a new process for it.
