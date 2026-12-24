---
section: Added
issue: 1621
---

**`app.fork(request)` and `testApp.fork(request)`** (#1621, second part): a new execution that starts right before
`fromStep` (`"<nodeId>"` or `"<nodeId>:<visit>"`) of a kept (or exported, `records`) execution, on the state its earlier
steps left. None of those steps runs again, so none is paid for or written twice. The fork has an execution id and a
thread of its own and never moves its source; `result.fork` (`ForkProvenance`) says what it forked from.

- A dry run (#1620) unless `dryRun: false`, which needs `allowSurrogateLiveEffects: true`: the source is a masked record
  (`fork.surrogate-live-refused` otherwise). A live fork is kept with `replayOf` set to its source and can be forked again.
- `overrides.mocks` lays boundary mocks over the dry run. `ForkError.SourceNotFound` (`fork.source-not-found`): no kept
  record (never kept, expired or erased), or one of another tenant.
- A fork runs as the tenant the call names, never as the one a record in `records` names: a record counts only when its
  own tenant and its contexts' tenant are both that one, and a refused one is not replaced by the history's.
- The graph enters at the visit through the `forkEntry` channel of its initial state.

No migration.
