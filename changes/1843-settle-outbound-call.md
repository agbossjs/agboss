---
section: Added
issue: 1843
---

**An operator settles a call of unknown outcome** (#1843): `app.settleOutboundCall({ tenantId, id, outcome:
"executed" | "not-executed", result?, actor, reason })`, `agboss executions settle-outbound <id>` (with `--remote` too)
and the control plane's `POST /outbound-calls/:id/settle` (`operate`; the operator is the token's). Nothing
ends such a call on its own; now a person who looked it up in the other system does. One winner of a settlement,
a reconciliation, a new attempt and another operator; the other system is never asked, nothing is sent, an ended
run is not started again. The same word said again by the same operator, because its answer was lost, gives the call as it
is kept, not `NotPending`, and writes its audit row again with the same `occurredAt`. The step that made the call goes on with `result`, or fails with
`OutboundCallError.ResultNotStored` (none given) or `OutboundCallError.NotExecuted`. New errors
`OutboundCallError.NotExecuted`, `.NotPending`, `.NotFound`. The audit log gets an `OutboundCallSettled` row (a
pseudonym of the actor, never the reason), and an answer that comes after the settlement is kept, told
(`AnsweredAfterSettlement`) and logged. A call that waits longer than `@Application({ pendingCallWarningAfter })`
(default `hours(24)`) is the warning `outbound-call.unsettled`; two gauges,
`agboss.cluster.outbound_calls.pending` and `agboss.cluster.outbound_calls.oldest_pending.age`, count them over
the whole application.

**For a store of your own:** `OutboundCallRepository` has three new abstract methods,
`findByTenantIdAndIdempotencyKey`, `settle` and `pendingSince`, and it names an actor now: it needs
`bindActorKeyring` and `anonymiseActor`, or an actor's anonymisation is refused. The claim of `markPending` carries the
new attempt's `timeout` and `ttl`, which the store writes over the earlier ones. The outbound-call and the erasure
contracts test them. The step `113` of a SQLite file is made when it is
opened (`agboss db status` shows the step `outbound-call-settlement`, stop-required), and no older build reads it then.
