---
section: Fixed
issue: 1609
---

**An idle thread that holds a `written` turn of a run is removed after its `ttl`** (#1609). A past turn that a shadow replay wrote names the execution it is of. The retention sweep took such a record, never run, for a live execution, so a record store that held one kept its thread for ever, past `@Memory({ ttl })`: a replay up to 0.1.3 wrote them into an application's own durable store listed in `providers`. Now a `written` record counts as ended. No migration: the next sweep removes the threads that were left.
