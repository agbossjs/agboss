---
section: Added
issue: 1621
---

**`app.fork(request)` and `testApp.fork(request)`** (#1621, second part): a new execution that starts right before
`fromStep` (`"<nodeId>"` or `"<nodeId>:<visit>"`) of a kept (or exported, `records`) execution, on the state its earlier
steps left. None of those steps runs again, so none is paid for or written twice. The fork has an execution id and a
thread of its own and never moves its source; `result.fork` (`ForkProvenance`) says what it forked from.

- A dry run (#1620), with the options `dryRun` gives. `dryRun: false` is `fork.needs-dry-run`, before anything is read.
- A value the record holds masked is stood for by a surrogate of its type, the same one wherever it is. `result.fork` names
  each such field (`maskedFields`), and says whether one is still hidden (`hasRedactedFields`).
- `overrides.mocks` lie over the mocks of `dryRun`, name by name; `result.fork.appliedOverrides.mocks` lists both. A mock of
  a tool or an action the workflow does not have is `fork.unknown-override-target`.
- A fork runs as the tenant the call names, never as the one a record in `records` names: a record counts only when its
  own tenant and its contexts' tenant are both that one, and a refused one is not replaced by the history's. No such record
  (never kept, expired or erased) is `fork.source-not-found`. One that is not whole, or two different ones of one id, is
  `fork.invalid-record`.
- `result.fork.workflow` has the version and the configuration hash of the workflow the source ran and of the one the fork
  runs. The agents of a fork do not remember the earlier turns of the source's thread (`hasThreadMemory: false`).

No migration.
