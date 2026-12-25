---
section: Fixed
issue: 1889
---

**An instance that froze while its execution came to rest no longer replaces the question of a newer one** (#1889): when
its lease had run out, another instance had ended the execution and a new one of the thread waited for an answer, the
first instance still wrote its paused run over the new one's, or removed it. A paused run is now kept only while its
execution has not ended and no newer one rests on the thread, and the end of an execution removes its own paused run only. **A
`PausedExecutionRepository` of your own**: `save` checks both in its own transaction; `wakeDemandContract` has the
cases. No migration.

**An older execution whose thread a newer one waits on no longer loses its deadline** (#1889): the store keeps one paused run
per thread, so the older one has none. Its deadline never ended it, and `app.resume` recorded the answer but failed with
`run.not-paused` until a worker's next look. Both now go on at once from its record and its last checkpoint. A build that may
not continue the execution is refused, as with a stored paused run. When its checkpoint cannot be read,
`app.resume` is refused and records nothing: the pause stays open and takes the answer later. `cancelExecution` ends it as before.
