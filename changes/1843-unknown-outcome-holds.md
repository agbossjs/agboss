---
section: Changed
issue: 1843
---

**Breaking: a call of unknown outcome holds the execution instead of failing its step** (#1843). When nobody can tell
whether a call through `Idempotency.sendOnce` or to an A2A agent was carried out, the execution is held as
`effect-outcome-unknown`: no `.onError(…)` for a wider error, no fallback in the component's own code, no retry and no undo
runs, because each could pay again what may be paid already. `app.listHeld` and `agboss holds list` name the call
(`unknownEffects[].callId`). Settle it with `app.settleOutboundCall` or `agboss executions settle-outbound <id>`; once every
such call ended, by an operator's word, a late answer or another execution's reconciliation, the hold ends by itself and the
step reads how its call ended. Nothing is sent for it again. `HeldExecution.onLift` and the log say what a lift does: the
execution `"continues"`, or it `"ends"` when it was cancelled.

Where every such call was made by an action and its `recovery` looks the call up, the framework asks again by itself, three
times at most (1 minute, 10 minutes and 1 hour after each hold): the step runs again, its own code before the call included.
`unknownEffects[].timesAsked` counts it; people are told of the hold once.

A workflow decides itself only where it says so: `onUnknown: "fail"` on the call, or `.onError(OutboundCallError.Unreconciled,
…)` for exactly that error (a route for `OutboundCallError` or `Error` does not take it; `skip()` and a join's `.onError` follow
the same rule). A call to an A2A agent whose `@A2AAgent` declares `effect: "pure"`, `"reads"` or `"writes-idempotent"` fails as
before. So does an MCP call outside `sendOnce`: its model reads that the call may have run and must not be repeated.

**A cancel over such a call.** When the step that made it has an undo, `app.cancel` is taken, undoes what is known and answers
`isUndoPending: true`; the execution stays held until the call is settled. Executed: the call is undone once. Not executed:
nothing is undone. Either way it ends `cancelled`. For the undo's sake the action's own code runs once more, with every new effect
refused (`executionContext.step.isForUndo`), and only when it is `effect: "idempotent"`; when nothing can be learned from it, the
execution stays held for a person (`unknownEffects[].needsUndoByHand`). Without an undo the execution ends `cancelled` as before,
with a warning (`execution.cancelled-with-unknown-calls`), an `OutboundCallLeft` row in the audit log, and the call still to be
settled.

The same holds when the caller ends the execution with its own `signal`; `executionContext.signal.reason` is then the cancel,
with the caller's reason as its `cause`. A store that does not answer while such a hold is stored, or while a cancelled
execution is ended, ends nothing: the call rejects with `ExecutionLeaseLostError`, and the next take of the lease goes on.

A step run alone in a unit test, without an application, rejects with an error of code
`execution.hold.call-outcome-unknown`, whose `cause` is the `OutboundCallError.Unreconciled`. That error has the new reason
`"attempt.unknown"`: the step ended after the call went out and before its end was recorded.

**For a store of your own:** `ExecutionLeaseRepository.clearFrameworkHold` and `latchHoldLift` take the epoch of the hold they
lift and change nothing when another hold stands by then; the lease contract tests it. The audit log has a new kind of row,
`outbound-call-left`; the audit log contract tests it.
