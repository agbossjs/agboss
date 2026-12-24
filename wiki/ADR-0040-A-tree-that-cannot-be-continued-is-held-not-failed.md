# ADR-0040: A tree the framework cannot continue is held, not failed

Status: accepted (#1458; #1453 decisions 33, 45, 61, 69, 80, 81). Builds on ADR-0037 (the tree-fence row) and
ADR-0030-A (a cancel is a fence).

## Context

A tree can reach a state the framework cannot continue safely and that is not the business process's fault: a
checkpoint value no key opens (a lost or rotated-out `piiSecret`, #1401), a node whose required input has no
value, a value restored under another configuration that no longer fits its DTO. Failing the execution would run
its undo and end hundreds of business processes because of one deployment; running the step on wrong data is
worse. The fault is the program's or the deployment's, so the cure is another build (or the restored key), not
the end of the process. Temporal keeps a workflow open on a non-determinism error for the same reason.

## Decision

1. **The framework freezes the tree in its own slot, `frameworkHold`**, on the tree's single `agboss_tree_fences`
   row (ADR-0037), beside an operator's `operatorPause`. It carries the reason (`HoldReason`), the build that held
   it (`configHash` in 0.1.2), `held_at`, `lift_at` (null until a lift begins) and a monotonic `hold_epoch`,
   incremented when a hold is raised and never lowered. Two slots, because a bad deployment must never overwrite an
   operator's manual `app.pause`, and the lifts differ: `app.unpause` clears the pause slot only, `app.liftHold`
   the hold slot only; with both set the tree stays frozen until both are cleared.
2. **Raising the hold is `InterruptMode.Immediate`.** In the same transaction it raises the one monotonic
   `fenced_through_token` to the root lease's token (`GREATEST`), so every fenced write of a stale step is refused
   (`checkTreeFence`), a `reclaim` while the hold is set inherits the fence, and the holder reads the hold at its
   next renewal and aborts the step in flight. A repeat on a held tree changes nothing: the first reason and epoch
   stay.
3. **No step runs, nothing is undone, the checkpoint is as it was.** The pass that meets the condition ends with
   a typed paused outcome (`ExecutionStatus.Paused`, `isHeld`, `holdReason`) — not an error and not a finish; the
   root's record rests `paused` (the thread's status `Held`), which no recovery continues. A crash between the
   fence and the record is found by the next instance at the lease take (`endedAtTake`: the tree is frozen), which
   parks the record and runs nothing. While held, nothing moves the tree: an answer is refused
   (`ExecutionError.Held`), an expiry, a reminder, a timeout change and a reassignment defer.
4. **The count is a production signal that must be zero.** Every hold is one log entry (`execution.held`) with the
   execution's ids and no value, one `onExecutionPause` event with `isHeld` (counted as
   `agboss.instance.executions.held` by workflow and reason), a gauge of the trees held now
   (`agboss.cluster.executions.held`) and a readiness component (`held-executions`, `Degraded`).
5. **Precedence `Cancel > Stop > {operatorPause, frameworkHold}`.** `app.cancel` of a held tree attempts its undo;
   when its checkpoint cannot be unsealed (or an undo step is incompatible with the running build) it fails closed
   with `ExecutionError.HoldUndoBlocked` before it writes anything — the checkpoint and the hold stay, the tree
   is never forgotten (the 0.1.1 path destroyed the checkpoint and the remaining undos on a failed undo).
   `app.stop` overrides the hold, undoes nothing and keeps a header-only `Stopped` record flagged
   `checkpointUnreadable: true`, so an operator always has a clean escape hatch when a key is lost for good. The
   hold goes with the tree's end. An undo that meets a stored outbound call nothing can read (#1763) raises the hold too:
   `app.cancel` rejects with the same error, its request stands, and the undo goes on after a lift or a second cancel. A
   stop asked while the tree is held then ends it although the cancel came first — the one exception to `Cancel > Stop` —
   and its record names each step left undone.
6. **Corrupt storage is not a hold.** A damaged row (malformed JSON/BSON) fails closed as
   `StoreError.UnreadableRecord`; only a value no key opens (`CheckpointUnsealError`) holds. A stored outbound call is the
   exception (#1763): a damaged one holds as well, since a failure in its place would let a side path pay again.
7. **A lift is crash-safe and does not count the time held.** `app.liftHold` (and `agboss holds lift`) latches
   `lift_at` on the tree's hold row first (a retry reuses the first instant, so downtime between attempts is nobody's),
   then moves every open pause's `expiresAt`, `remindAt` and `maxExpiresAt` later by `liftAt - heldAt`, once per hold
   epoch (`shiftedHoldEpoch`, checked and written in the pause's own compare-and-set), and only then clears the hold. The
   shift is by wall-clock (the `BusinessClock`): the `WorkingCalendar` is not run again, as a pause's working-hours
   deadline is computed once when it opens (ADR-0035). A pause that had expired before the hold began is only marked,
   never revived; a shifted deadline never passes the run's or a quorum's (`boundAt`); a reminder the deadline overtakes
   is cleared. No user code runs inside the store's step. The call returns counts: the unfrozen tree is continued by its
   holders — the recovery sweep wakes a `paused` root with no open pause as a parked orphan, the answered-pause wake and
   the pause timers do the rest — never by the lift itself. A step that must not run leaves no failed record and undoes
   nothing, so the lift continues the tree from the step it was held at.

## Consequences

- Executions wait until someone looks: a gauge, a health component and commands (`app.listHeld`,
  `app.liftHold`, `app.cancelHeld`) list and decide them together.
- A caller whose execution is held gets "paused, and why" instead of an error.
- The store contracts gain `raiseFrameworkHold`, `clearFrameworkHold` and `listFrameworkHolds` and the `hold` of
  `pauseOf`; the PostgreSQL and MongoDB stores follow (`agboss_tree_fences` is read `FOR SHARE` after the child
  lease and the fenced-effect marks, as in ADR-0037's lock order).
