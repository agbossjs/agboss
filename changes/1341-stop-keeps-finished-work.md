---
section: Fixed
issue: 1341
---

**`app.stop` no longer undoes finished work** (#1341): when a step failed after a stop was accepted, or a failed step's undo was just about to
begin, the automatic undo still ran, and a finished payment was refunded. A stop and the beginning of an undo now have one order in the
store. A stop that comes first keeps what was done, and no `.onError` path is taken after it. An undo that began first is ended, never left half
done, also by the next instance, and `result.compensations` says how it ended. An effect whose outcome nobody knows still holds the
execution: a stop does not decide it. A cancel undoes as before, also after a stop, as long as the execution is still stopping.

**Migration**: `app.stop` rejects with `ExecutionError.AlreadyTerminal` once the undo of the whole execution has begun, unless the execution is held.
A failure that began an undo is final: after a crash the failed step is not run again, the execution goes on from that failure.

For a store of your own, breaking: `ExecutionLeaseRepository` has two new methods, `beginUndo` and `finishUndo`; `requestStop` answers whether
the stop was accepted; `markedOf` is abstract and names the undos and the stop of a held execution. The rules are in `@agboss/core/stores`
(`begunUndoOf`, `finishedUndoOf`, `refusesStop`, `stopRefusesWrite`), and the contracts check them.
