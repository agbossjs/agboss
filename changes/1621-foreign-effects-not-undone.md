---
section: Fixed
issue: 1621
---

**An execution that fails no longer undoes what another execution did** (#1621): a step answered by another execution's
record under a business key (`sendOnce` or `runOnce`: replayed, joined or reconciled) had its undo action run when its own
execution failed or was cancelled, so a payment the other execution had made and stood by was refunded. Such a step is not
undone any more, and `result.compensations` says so (`status: skipped`, `skipped.others`). A step with an effect of its own beside a foreign one, or whose record does not say who made it, is not undone either:
everything else is undone, then the execution is held with `HoldReason.EffectOutcomeUnknown`, and `unknownEffects` says in
`mixed` which effects are its own and which are not. What an execution did itself, also before a crash, is undone as before.

An undo action on an `.onError` side path follows the same rule: the node is skipped when every effect it would undo is another
execution's, the flow goes on, and the step's record says so in `undoSkipped`. A later node that requires the output of the
skipped undo holds the execution with `HoldReason.RequiredInputMissing`; an `optional` slot gets `undefined`.

**A payment is refunded once, and never while another execution relies on it.** Before an undo action runs, each effect of its
step under a business key is marked in its record. The undo does not run when another execution was given the effect meanwhile, when
its record expired, or when another step of the same execution made the effect: then it is skipped
(`CompensationStatus.Skipped`), or the execution is held and `unknownEffects` says why in `mixed` (`reliedOn`, `expired`, `pending`,
`otherSteps`). Two steps that charge one business key used to refund it twice when the refund had no business key of its own.

**An undo acts on the charge its own values name.** A payment belongs to the step, and the visit of it, that made it. Its undo action on a
side path undoes that one, in a loop over orders and for several instalments of one order too; a visit held back by a limit undid the
newest open charge, also of another order. A step that was only given the payment again is not undone, and while such a step stands,
undoing the one that paid in a part of the execution holds it (`reliedOn.visits`).

**`compensateWith` belongs on the action that makes the payment.** When that action declares none and succeeded, its payment stands: the undo of a
later step that was only given it again is skipped, also when the whole execution fails, where it refunded before.

The record of a failed execution lists the undos and skips a failed join did for the steps of a finished child too, as that of a finished one does.

**A business key whose effect was undone is used up — breaking**: `runOnce` and `sendOnce` under it fail with
`IdempotencyError.EffectUndone` (`idempotency.effect-undone`), where they used to answer with the result of the refunded
payment. A new attempt after a refund needs a new business key, `charge:order-42:attempt-2`, say. Give an effect with an undo a `ttl`
longer than the longest run, its pauses included, or `Ttl.Forever`.

These defects were in 0.1.3 as well.

For a store of your own: `FencedEffectRepository` and `OutboundCallRepository` have two methods more, `markUndoBegun` and
`relyOn` — breaking; what they must do atomically is in [Your own store](Your-own-store), and the contracts check it. `attemptOwner` of an outbound call is no longer a bare UUID, it also names the step that makes the
attempt. Keep it as it is, at most 255 characters, and compare it exactly. A replayed `runOnce` says `isWriterUnknown` when the row under a
business key does not name its step: spread `replayWriterOf(key, stored)` of `@agboss/core/stores` into the outcome instead of
`replayedFrom: replayedFromOf(key, stored)`. `replayedFrom` of an outbound call names the step that made the last attempt, not the one that
recorded the call first.

A SQLite file is brought to schema 117 when it is opened (`agboss db status` shows the step `effect-undo-marks`, stop-required), and no older
build reads it then.
