---
section: Fixed
issue: 1609
---

**An idle thread that holds a `written` turn of a run is removed after its `ttl`** (#1609). The past turns a shadow replay writes name the execution they are of. The retention sweep took such a record, never run, for a live execution, so a record store that held one (an application's own durable store listed in `providers`) kept its thread for ever, past `@Memory({ ttl })`. Now a `written` record counts as ended. No migration: the next sweep removes the threads that were left.
