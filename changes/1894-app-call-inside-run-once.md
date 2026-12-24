---
section: Breaking
issue: 1894
---

**A call of the application that starts or moves an execution is refused inside `Idempotency.runOnce`** (#1894). Inside `runOnce` only the effect's own write and reads of the same database belong to the transaction. A call that leaves the
process, counts a spend, or starts or moves an execution is refused there with `IdempotencyError.ExternalCallInTransaction`
(`idempotency.external-call-in-transaction`) on every store, before anything is sent or changed, and whatever is configured.
Make it before or after `runOnce`.
It is the rule of #1317, here for the application: the transaction covers none of what another execution does, so make such a
call after `runOnce`, or in a step of its own. Refused are `execute`, `simulate`, `enqueue`, `enqueueResume`, `resume`, `fork`, `cancel`, `stop`, `pause`, `unpause`,
`steer`, `setPauseTimeout`, `reassignPause`, `liftHold`, `cancelHeld`, `settleOutboundCall`, `recordFeedback`, `eraseData`, `cancelErasure` and
`activateBuild`. That includes `app.enqueue`: the root queue is not an outbox of the caller's transaction; it has an
`idempotencyKey` of its own for a call that may be repeated. Calls that only read are not refused.
