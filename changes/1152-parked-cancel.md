---
section: Fixed
issue: 1152
---

**A cancel of a paused execution is finished when the instance that took it is gone** (#1152): an execution
an operator had parked with `app.pause` stayed `paused` for ever, its undo never run, when the process died
right after `app.cancel` wrote its request, or when `app.cancel` was called on an `Ingress` instance, which
only writes the request. The recovery sweep (an instance with `ExecutionRole.All` or `Worker`) now ends it: a cancel with its undo run once, an `app.stop` with nothing undone. No migration.
