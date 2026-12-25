---
section: Fixed
issue: 1850
---

**A cancelled tree no longer forgets what its child still did on another instance** (#1850): a queued child
(`ChildPlacement.AnyWorker`) whose undoable action completed after the cancel was not undone, and nothing said so. The
instance that ends the tree now waits for the child's worker as long as that worker holds the child's lease, then undoes
every completed action once. After `compensationTimeout` the wait is logged once, with the actions that still run (`compensation.child-still-running`).
When the worker is lost during an undoable action, the outcome is unknown: the tree is held with the new
`HoldReason.EffectOutcomeUnknown` (`"effect-outcome-unknown"`), `app.listHeld` and `agboss holds list` name the actions
(`unknownEffects`, with the step and its visit), and `app.liftHold` ends the tree once a person has looked. Only a success
settles it: when another worker runs the action again and fails, the first run may still have taken effect. That is so too when
the child took the failure itself and ended well: an execution that finished before is held now at its end. Breaking for a store of your own:
`ChildExecutionQueueRepository` has the new read `findAllByTenantIdAndRootExecutionId`, checked by the queue's contract; it
needs an index on `(tenant_id, root_execution_id)`.

**A failed join no longer forgets a queued child that is still paying** (#1850): when a branch failed (`FailFast`) or a
quorum was decided, a child with `ChildPlacement.AnyWorker` beside it was neither told to stop nor undone, and the
execution went on or ended without its undo. It is now stopped, waited for and undone as a child on the same instance is, and so
is what it queued itself. A join, and a quorum decided early, therefore takes as long as such a child needs to stop; a
child no worker has claimed yet is withdrawn at once.

**A child stopped by a failed join never cancels the execution** (#1850): when the instance was lost, or the execution was held,
between the failed branch and its join, the pass after it read the stopped child as a cancel of the whole execution. All of it
was undone and it ended `cancelled`, though nobody had cancelled it. It now goes on past its failed join, to its `.onError(…)`.

**`app.cancel` answers at `compensationTimeout`, and says whether the undo is still owed** (#1850): the new
`CancelOutput.isUndoPending` is `true` when the call returned before the cancelled execution had ended: it was running, here or
on another instance, or its undo takes longer. The undo goes on without a new call; if it fails or the execution is held
after that, the record, `app.listHeld` and the log (`compensation.failed-after-cancel`) say so, since the call cannot reject any
more. Do not treat an effect as refunded while it is `true`. `/control/v1` and `agboss threads cancel` give the field too.
**Breaking** for code that compares the output as a whole, and for a cancel of a paused execution whose undo takes longer
than `compensationTimeout`: it returned only after the undo.

**The record of an execution that ends says what it still owes** (#1850): `ExecutionHistoryRecord.owedEffects` names the
undoable actions its children still run on other instances, for `app.getExecution`, `app.listExecutions` and the control
plane, while the undo waits for them. **Breaking** for a history store of your own: `ExecutionHistoryRepository` has the new
write `recordOwedEffects`, checked by the history contract; the merge is `owedRecordOf` of `@agboss/core/stores`.

**An execution finishes only when nothing below it is left without an undo** (#1850): right before it finishes, everything its
child workflows did is read from the stores once more, at any depth and wherever they ran. A payment of a child that was given
up or lost with its instance is undone then, whatever steps ran since; when its undo fails, the execution ends `failed`. When
the instance of the execution itself was lost during an undoable action, and the action did not succeed afterwards, the
execution is held as `effect-outcome-unknown` instead of ending. Before, both could end without a word. An application whose
child workflows have undoable actions pays one more read of the checkpoints for each finish.

**A step whose instance was lost and whose second run fails is held before the failure is taken** (#1850): the error of the
second run says nothing of the first one. For an action with an undo, in the execution's own process or in a child workflow on another worker, the whole execution is held as
`effect-outcome-unknown` before `.onError(…)` runs and before it ends `failed`; the hold names the action, the step and its
visit. **Breaking** for whoever relies on `failed` or on the side path after a crash. Nothing changes when the second run
succeeds, for an action without an undo, or when the lost run had recorded its call of `Idempotency.sendOnce` and every such call of the
step was definitely refused. After `app.liftHold`
the step runs once more, a child goes on from it on any worker that may take it, and an instance lost in that run as well holds the
execution again. It cannot be switched off.

**An execution cancelled right after its finish was reached is undone** (#1850): the finish keeps the actions without
`committedBy` that nothing undid. When a cancel was accepted before the finish was recorded, or the last look over the child
workflows failed the execution, it ended `cancelled` or `failed` and those actions stayed done without a word. They are
undone now. What an action named in `committedBy` has committed stays, and so does everything after `app.stop`.

**A holder that lost an execution can no longer record its finish** (#1850): an instance that stalled right before the write,
while another one took the execution over, undid it and ended it as `failed`, could still write `answered` over that end. The
write itself refuses now, and that instance hands over. **Breaking** for a record store of your own:
`ExecutionRecordRepository.completeUnlessInterrupted` gets a fourth argument, the lease of the holder (`FinishingLease`). In
its transaction the store must refuse when the record has ended (checked by the record contract), and when the execution's
lease row carries another token or another instance.

**Nor its failure, its cancel or its stop** (#1850): that write was made without a condition, so an instance that had lost an
execution could end it as `failed` while another one worked on it, or over the answer that one had recorded. It is refused too
now. **Breaking** for a record store of your own: the new method `ExecutionRecordRepository.completeUnderLease`, which answers a
`RecordEnd`.

**Nor does a worker that could not start a queued root** (#1850): a worker that waited past its lease in your code, for instance in a
budget's `maxSpend`, and then got an error, recorded the root as `failed` while another worker ran it, and its payments stayed.
It leaves the root and its queue row to that worker now. A queued root whose input or payload cannot be read is ended as
`failed` only when it never began; one that began is continued by recovery.

**A finish that was recorded although its write reported an error stays the finish** (#1850): when the connection was lost right
after the commit, the execution was recorded as `failed` over its own answer, with its payments kept. The store is asked once
more now, and the call returns the answer.
