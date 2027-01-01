# Payment scenarios

Every way we know to charge or refund a customer twice, or to lose a payment, and what AGBoss does
in each (#653). For each scenario, five things:

- **Wrong:** what goes wrong without protection. The full example does exactly this.
- **AGBoss:** the mechanism that stops it.
- **Guarantee:** the guarantee it rests on, `P1`–`P9` of [Guarantees](Guarantees), with the
  assumptions (`A1`–`A22`) it needs. When an assumption does not hold, the guarantee does not
  either.
- **Boundary:** where the framework's job ends and the gateway's (`G1`–`G6`,
  [Payment gateways](Payment-gateways)) or the application's begins.
- **Proof:** the core test or fault scenario that proves AGBoss's side
  ([Guarantees across processes](Guarantees-across-processes)), and the scenario's id in the full
  example.

This page claims nothing beyond [Guarantees](Guarantees). Where a scenario has no proof in the
core, it says so. Gateways are named only to identify their public APIs: these are independent
notes, not affiliated with or endorsed by any of them ([the notice](Payments#the-notice)).

The mechanisms, by their short names:

| Name | What it is | Where |
| --- | --- | --- |
| **Idempotent write** | `Idempotency.runOnce`: a write to the store's own database, once per key, refused for a superseded lease in the same transaction | [Several instances](Several-instances#the-fenced-effect-500) |
| **Business key** | A `runOnce` or `sendOnce` keyed by what it is about (`order:42`), not by the step | [Several instances](Several-instances#business-idempotency-keys-508) |
| **Outbound call** | An intent recorded before a call to another system, settled after it (`Idempotency.sendOnce`), recovered when left pending | [Several instances](Several-instances#calls-that-leave-the-system-505) |
| **Lease and fence** | One owner per execution tree; a holder past its lease writes and sends nothing | [Several instances](Several-instances#the-execution-lease) |
| **Undo once** | An automatic undo is marked done and never runs again | [Guarantees across processes](Guarantees-across-processes#what-is-left-to-the-application-and-to-downstream-systems) |
| **Pause answered once** | A pause goes from pending to resolved once; a second answer is refused | [Pauses](Pauses#concurrent-answers) |

## Summary

| ID | Scenario | AGBoss mechanism | Left to |
| --- | --- | --- | --- |
| [PS1](#ps1-a-retry-after-a-timeout) | A retry after a timeout | Outbound call | Gateway: G1–G3 |
| [PS2](#ps2-a-crash-after-the-charge-before-the-checkpoint) | A crash after the charge, before the checkpoint | Idempotent write, outbound call | Application: calls outside them |
| [PS3](#ps3-a-zombie-after-a-takeover) | A zombie after a takeover | Lease and fence | Gateway: G1, for a request already on the wire |
| [PS4](#ps4-the-zombie-reaches-the-write-first) | The zombie reaches the write first | Lease and fence | — |
| [PS5](#ps5-a-crash-after-the-send-before-the-answer) | A crash after the send, before the answer | Outbound call | Gateway: G2 |
| [PS6](#ps6-support-levels-full-no-lookup-no-keys) | Support levels: full, no lookup, no keys | Outbound call | Gateway: G1–G6 |
| [PS7](#ps7-the-model-calls-the-charge-tool-twice) | The model calls the charge tool twice | Business key | Application: where the key comes from |
| [PS8](#ps8-two-executions-for-one-order) | Two executions for one order | Business key | Application: the in-flight answer |
| [PS9](#ps9-parallel-branches-charging-one-aggregate) | Parallel branches charging one aggregate | Business key, fenced effect | Application: the aggregate's invariant |
| [PS10](#ps10-a-saga-a-charge-and-its-refund-each-replayed-or-interrupted) | A saga: a charge and its refund, replayed or interrupted | Undo once, outbound call | Application: refund through the outbound call |
| [PS11](#ps11-a-pause-answered-twice) | A pause answered twice | Pause answered once | Application: one pause per payment |
| [PS12](#ps12-a-rolling-deploy-or-a-graceful-stop-mid-payment) | A rolling deploy or a graceful stop mid-payment | Lease and fence, recovery | Application: stable keys across versions |
| [PS13](#ps13-clock-skew-and-lease-expiry) | Clock skew and lease expiry | Lease and fence | Platform: A3–A5 |
| [PS14](#ps14-the-database-lost-mid-commit) | The database lost mid-commit | Idempotent write, outbound call | — |
| [PS15](#ps15-a-webhook-delivered-twice) | A webhook delivered twice | Business key, pause answered once | Application: signature check |
| [PS16](#ps16-webhooks-out-of-order) | Webhooks out of order | — | Application |
| [PS17](#ps17-the-idempotency-key-expires-before-a-retry) | The idempotency key expires before a retry | Outbound call: unknown errors recovered, the key's age and window | Gateway: G3; application: the classification, the recovery window, the order row |
| [PS18](#ps18-a-partial-capture) | A partial capture | Business key | Gateway: over-capture |
| [PS19](#ps19-a-refund-retried) | A refund retried | Business key, outbound call | Application: one key for every refund path |
| [PS20](#ps20-a-void-and-a-capture-race-on-one-authorization) | A void and a capture race | Business key | Gateway: its state machine |
| [PS21](#ps21-a-redirect-or-3ds-flow-the-browser-retries) | A redirect or 3DS flow: the browser retries | Business key, pause answered once | Application: read the outcome from the gateway |
| [PS22](#ps22-a-retry-with-another-card-after-a-decline) | A retry with another card after a decline | Business key | Application: numbering attempts |
| [PS23](#ps23-two-requests-under-one-key-at-once) | Two requests under one key at once | Outbound call | Gateway: in-flight duplicates |

## Failures of the process

### PS1. A retry after a timeout

The gateway charged, but the answer was lost.

- **Wrong:** the step retries with a new idempotency key, or with none: two charges.
- **AGBoss:** the charge is an outbound call. There are two cases:
  - **The step's signal aborts the wait** (its timeout, a lost lease, a cancel). The intent stays
    pending, and the next attempt runs the call's `recovery`, which looks the payment up (G2) before
    anything is sent again.
  - **The SDK throws** (#657). Unless the call's `isDefiniteFailure(error)` returns `true` — the
    gateway answered that it did not charge (a decline, a validation error) —, the error is of
    unknown outcome: a 5xx after the gateway charged, a reset connection, the SDK's own timeout.
    The intent stays pending, exactly as after a crash, and the next attempt runs the `recovery`
    before anything is sent again. Only a definite failure is recorded `Failed` and sent again
    under the same `call.idempotencyKey`, with no lookup: it moved no money.
- **Guarantee:** P3. Assumptions: A6, A7 (the gateway's G1–G3) and A15 (only a definite failure is
  classified so; the default, anything unclassified, is unknown).
- **Boundary:** an error the application marks definite while the gateway did charge is resent
  without a lookup — safe only while the gateway keeps the key. Mark only the errors your gateway
  documents as "nothing was processed" ([Payment gateways](Payment-gateways#the-requirements)).
- **Proof:** `s14-ambiguous-answer-reconciled` — the gateway charges and its answer is lost (a 502),
  the pod is killed in the failed tree's undo, the gateway forgets the key, the order is paid
  again: reconciled, one payment; its sabotage (every error definite, as before #657) pays twice
  ([`sabotage.test.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/tests/faults/sabotage.test.ts),
  on SQLite and PostgreSQL); `tests/app/outbound-call-ambiguous.test.ts`; `s09-crash-after-send`.
  Full example: `ps1`.

### PS2. A crash after the charge, before the checkpoint

The step's effect is done, but its checkpoint was not written, so the step runs again.

- **Wrong:** a plain HTTP call or database write in the step: it happens twice.
- **AGBoss:** a fenced effect finds its key and returns the stored result (`Replayed`). An outbound
  call finds its intent `Completed` and returns the stored receipt. Nothing is sent again.
- **Guarantee:** P2, P3. Assumptions: A1, A2, A11.
- **Boundary:** a side effect outside an idempotent write or an outbound call happens **at least once**.
- **Proof:** `s03-crash-after-charge`, `s03b-crash-after-payment`. Full example: `ps2`.

### PS3. A zombie after a takeover

A pod freezes (a GC pause, `SIGSTOP`, a VM migration). Its lease expires, and another pod takes the
tree over and charges. Then the frozen pod wakes up and charges too.

- **Wrong:** a write or a call that checks no fence: two charges.
- **AGBoss:** every fenced write checks the lease in the write's own transaction, so a superseded
  token is refused (`ExecutionError.Fenced`, a hand-over). Before an outbound call is sent, the
  lease is renewed (`renewNow()`) and checked on the holder's monotonic clock (`assertHeld()`),
  with nothing awaited in between.
- **Guarantee:** P1, P3. Assumptions: A2–A6.
- **Boundary:** a request already on the wire when the pod froze can arrive after the new holder's.
  Only the gateway's key (G1) makes it one payment (A6).
- **Proof:** `s05-zombie-write-refused`, `s05d-zombie-recorded-not-sent`, `s04-lease-expires`. Full
  example: `ps3`.

### PS4. The zombie reaches the write first

The same zombie, but its write reaches the store **before** the new holder's.

- **Wrong:** a store that reads the lease, then writes in another round trip: the zombie's write
  goes in, the new holder replays it, and the zombie's result wins.
- **AGBoss:** the fenced-effect and outbound-call stores check the lease row in the write's own
  transaction (`LeaseCheck.Atomic`, on the lease store's backend). A store that opts out
  (`LeaseCheck.WithoutDoubleChargeProtection`) must never back payments.
- **Guarantee:** P1–P3. Assumptions: A1, A2.
- **Boundary:** none on AGBoss's side; your own store must pass `storeConformance` and `faultSuite`
  ([Your own store](Your-own-store)).
- **Proof:** `s05b-zombie-reaches-charge-first`, `s05c-zombie-reaches-payment-first`, and their
  sabotage runs. Full example: `ps4`.

### PS5. A crash after the send, before the answer

The pod dies after the request left and before the answer came back. Nobody knows whether the
customer was charged.

- **Wrong:** the recovered step sends again.
- **AGBoss:** the intent is still pending, so the next holder runs the call's lookup (`OutboundRecovery.permanentLookup` or `lookupWithin`) with the
  call's key. The answer is one of:
  - `Reconciliation.completed(result)`: the payment exists, nothing is sent (`Reconciled`);
  - `Reconciliation.notExecuted()`: it never arrived, so it is sent once more under the same key;
  - `Reconciliation.unknown(reason)`: `OutboundCallError.Unreconciled`, nothing sent, and the execution is
    [held](Held-executions), so that no side path pays elsewhere (#1843). An operator looks the call up and says what became
    of it (`app.settleOutboundCall`, `agboss executions settle-outbound`); the execution then goes on by itself.
- **Guarantee:** P3. Assumption: A7 (G2, or G6).
- **Boundary:** without a lookup (G2), a recovery can only say `unknown`, and a person decides.
- **Proof:** `s09-crash-after-send`, `s10-one-order-two-executions`. Full example: `ps5`.

### PS6. Support levels: full, no lookup, no keys

What the same failures do on gateways that offer less. The full example runs every scenario on
three stub gateways:

| Level | The stub offers | PS1 timeout | PS5 crash before the answer | A late replay |
| --- | --- | --- | --- | --- |
| **Full** | keys (G1), lookup (G2), retention (G3), first response (G4), conflict (G5), status (G6) | one charge (`Reconciled`, the SDK's error or the aborted wait alike, #657) | one charge (`Reconciled`) | one charge: by the lookup, whatever the key's age |
| **No lookup** | keys, no lookup | one charge: `unknown`, a person decides — or `OutboundRecovery.replayWithin(window)` replaying the key while it lives, refused after its window (#658, #795) | `unknown`: a person decides, or `replayWithin` relying on G1 inside its window | no new charge: past the window the replay is refused, a person decides |
| **No keys** | neither | one charge, `unknown` only (#657): a replay (`notExecuted()`) would charge **twice** | `unknown` only | one charge, `unknown` only (#657) |

- **Wrong:** a gateway without keys turns a timeout's retry into two charges, one without a
  lookup turns a crash before the answer into a guess. Without keys, two requests that meet at
  the gateway charge twice whatever AGBoss does (PS23).
- **AGBoss:** the same intent, claim and recovery on every level; what it can tell depends on
  what the gateway offers (the table).
- **Guarantee:** P3, through A7.
- **Boundary:** a gateway without keys or without a lookup is **not supported**
  ([Payment gateways](Payment-gateways#the-ten-gateways)).
- **Proof:** `paymentGatewayChecklist` against `FakePaymentGateway` at each level. Full example:
  `ps6`.

### PS12. A rolling deploy or a graceful stop mid-payment

A pod gets `SIGTERM` while a charge is in flight, and the tree is continued on a pod running the new
version.

- **Wrong:** the new version names the effect differently, or builds the business key in another
  format: the same order gets a new key, and is charged again.
- **AGBoss:**
  - A stopping pod waits for its running step bodies. It releases a tree's lease only once they
    returned, so no other pod reruns a step that is still running here (#367).
  - Recovery continues a tree only on a build whose snapshot is the same or provably compatible at the node it rests at,
    and whose `buildSequence` is not below the build that took it last ([ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots)),
    unless the workflow's `onIncompatibleResume` says `ResumeDecision.Resume` for what the relation refuses.
  - A changed request shape under the same business key is a different fingerprint:
    `IdempotencyError.KeyConflict`, refused, never charged.
- **Guarantee:** P1, P3. Assumptions: A1, A6.
- **Boundary:** while intents are in flight, keep three things the same across versions: the
  business key's text, the effect's name and the request the fingerprint is made of. Set
  `shutdownTimeout` below the platform's grace period, and close the app on `SIGTERM`
  (`createApp(App, { handleSignals: true })` or `serveAppHttp`; by default `createApp` takes no signal).
- **Proof:** `s01-sigterm-drains`, `s01b-sigterm-shorter-than-step`, `s11-short-grace`,
  `s11b-shutdown-timeout-above-grace`. Full example: `ps12`.

### PS13. Clock skew and lease expiry

One pod's clock runs ahead or behind the others.

- **Wrong:** expiry decided on the caller's clock: a pod ahead takes a live lease, and both pods
  charge.
- **AGBoss:** the store decides expiry by its own time (the database's clock). The holder counts
  down its lease from when it sent the request, on its monotonic clock and its wall clock at once,
  minus a 1 s margin.
- **Guarantee:** P1, P3. Assumptions: A3 (the database's clock is slewed, never stepped), A4 (drift
  ≤ 1 s per 30 s), A5 (no pause that stops both of the holder's clocks).
- **Boundary:** a stepped database clock (a failover to a replica whose clock differs) breaks P1's
  "one holder trusts the lease"; fenced writes are still refused (A2), and a send already decided
  rests on G1.
- **Proof:** `s13-clock-ahead`, `s13-clock-behind`, `lease-skew-charge.test.ts`. Full example:
  `ps13`.

### PS14. The database lost mid-commit

The connection drops while a write commits. The pod does not know whether it committed.

- **Wrong:** "the write failed, so charge again".
- **AGBoss:**
  - `Idempotency.runOnce` commits or rolls back as one transaction. Run again, it finds its key
    (`Replayed`) or runs once.
  - When an outbound call's completion may not have committed, its intent may still be pending,
    and the next attempt recovers it.
  - A pod that cannot renew its lease stops and writes nothing.
- **Guarantee:** P1–P3. Assumptions: A1, A2.
- **Boundary:** none on AGBoss's side.
- **Proof:** `s08-database-cut`, `s08b-database-back-after-expiry`. Full example: `ps14`.

## Duplicates the application makes

### PS7. The model calls the charge tool twice

One agent loop calls the charge tool twice, or two visits of the agent each call it. These are two
tool calls with two step keys.

- **Wrong:** the charge keyed by its step (`runOnce({ name: "charge", ttl, execute })`, no `key`): two
  charges.
- **AGBoss:** a business key, `runOnce({ name: "charge", key: \`order:${orderId}\`, fingerprint, ttl, execute })`. The second call gets the first's receipt (`Replayed`; `Joined` while the
  first is still sending on this instance). A call for the same order with another amount is
  `IdempotencyError.KeyConflict`, and nothing is sent.
- **Guarantee:** P2, P3. Assumption: A8 (one idempotency secret on every instance, #825).
- **Boundary:** make the business key from the order the execution works on, never from text the
  model wrote. An approval (a pause) or a tool interceptor can stop a charge the model should not
  make; the key only makes it once.
- **Proof:** the business-key tests of the core (Several instances → Business idempotency keys).
  Full example: `ps7`.

### PS8. Two executions for one order

A double click, an HTTP request retried by a proxy, two threads of one customer.

- **Wrong:** a step-keyed charge in each execution: two charges.
- **AGBoss:** the same business key in both. The second finds the first's intent:
  - completed: the first's receipt (`Replayed`, with `replayedFrom` naming who made it);
  - pending under a lease still live on another pod: `OutboundCallError.InFlight`, nothing sent;
  - pending under a lease that ended: it recovers, and only the winner of the compare-and-set
    sends.
- **Guarantee:** P2, P3. Assumptions: A1, A8.
- **Boundary:** route `OutboundCallError.InFlight` to an answer like "payment in progress". Never
  route it to a new charge.
- **Proof:** `s10-one-order-two-executions`. Full example: `ps8`.

### PS9. Parallel branches charging one aggregate

Parallel branches, or `ChildPlacement.AnyWorker` children, charge one customer or draw on one
balance.

- **Wrong:** each branch charges by its own step key: the same charge made twice, or two charges
  that together exceed the balance.
- **AGBoss:**
  - The same charge made by two branches: one business key, so one charge.
  - Two distinct charges against one balance: the business row's own constraint, checked inside
    the idempotent write's transaction (A11), refuses the one that would exceed it.
  - Each branch's fence is its own (`fence.scopeKey`); key no fencing mark by a shared business
    row.
- **Guarantee:** P2. Assumption: A11.
- **Boundary:** the aggregate's invariant (a balance, a limit) is the application's: "a shared
  aggregate needs its own locking" (Several instances → Fencing external writes).
- **Proof:** none in the core for the aggregate's invariant; the idempotent write's contract cases.
  Full example: `ps9`.

### PS10. A saga: a charge and its refund, each replayed or interrupted

A later step fails, so the charge's undo refunds it. A pod dies or freezes during the charge or
during the refund.

- **Wrong:** the refund is a plain call in the undo action: a pod that dies after the refund and
  before the undo is marked done refunds again.
- **AGBoss:**
  - A crash is a hand-over, never a failure: nothing is undone (P5).
  - An undo marked done never runs again on any pod (#607).
  - An undo's own key is `<step key>:compensation`: put the refund behind an outbound call under
    it, or under a business key.
- **Guarantee:** P5, P3. Assumptions: A1, A2.
- **Boundary:** between the refund's effect and the undo's done mark, the undo runs again under the
  same key. So it is exactly once only when the refund itself is fenced (an outbound call or a
  fenced effect). A holder frozen **inside** the undo action, past its lease, goes on running your
  code there; only a fenced refund is refused then (#640).
- **Proof:** `s12-real-failure-undone-once`, `s12b-marked-undo-not-again`,
  `undo-once.matrix.test.ts`. Full example: `ps10`.

### PS11. A pause answered twice

Two approvers press "approve" on one payment at once, or a webhook and an operator answer the same
pause.

- **Wrong:** the caller stores the approval and acts on each call.
- **AGBoss:** a resume first moves the pause from `Pending` to `Resolved` atomically. The second
  answer gets `PauseError.Closed` and moves nothing.
- **Guarantee:** the pause's own contract ([Pauses](Pauses#concurrent-answers)); the charge that
  follows is P3.
- **Boundary:** two **different** pauses for one payment (two executions each asking) are two
  answers. The charge after them still needs a business key.
- **Proof:** the pause tests (`testWith(App, { instances: 2 })`). Full example: `ps11`.

### PS22. A retry with another card after a decline

The card is declined. The customer tries another card for the same order.

- **Wrong:** a new business key for every try: a try that timed out and was in fact charged is
  charged again by the next try.
- **AGBoss:** the same business key with another request is another fingerprint:
  `IdempotencyError.KeyConflict`, refused, nothing sent.
- **Guarantee:** P2.
- **Boundary:** the application numbers payment attempts on its order row (`order:42:attempt:2`).
  It moves to the next attempt only once the previous one is **known** to be declined, never after
  an unknown outcome.
- **Proof:** the business-key conflict tests. Full example: `ps22`.

## The gateway's side

### PS15. A webhook delivered twice

Gateways deliver webhooks at least once, so the same event can arrive twice, or on two pods at
once.

- **Wrong:** every delivery is handled: an order marked paid twice, a fulfilment started twice.
- **AGBoss:**
  - The webhook starts an execution, and the step that applies it is a fenced effect under a
    business key made of the gateway's event id (`event:<gateway>:<eventId>`). The second delivery
    replays it.
  - A webhook that answers a pause (the payment's outcome) answers it once; the second gets
    `PauseError.Closed`.
- **Guarantee:** P2. Assumption: A9 (the write happens inside a step).
- **Boundary:** verifying the webhook's signature is the application's. A handler that writes
  outside an execution has no fence (A9).
- **Proof:** none in the core beyond the business key's own tests. Full example: `ps15`.

### PS16. Webhooks out of order

A refund event arrives before the payment's success event, or a failure of an old attempt after the
success of a new one.

- **Wrong:** each event's payload is applied as it comes: a refunded order ends "paid".
- **AGBoss:** nothing. AGBoss does not order another system's events.
- **Guarantee:** none: P1–P5 say nothing about the order of another system's events.
- **Boundary:** the application. Treat the event as a hint: in the step, read the object's
  current status from the gateway (G6) and move the order's state only forward.
- **Proof:** none in the core. Full example: `ps16`.

### PS17. The idempotency key expires before a retry

The gateway keeps keys for a day (or three); the retry comes later. A pause answered after a
weekend, an operator's retry, a customer paying again the next day.

- **Wrong:** rely on the gateway's key alone: past its retention, a repeat is a new charge.
- **AGBoss:**
  - A `Completed` intent replays the stored receipt for the call's `ttl`, and nothing reaches the gateway.
  - A `Pending` intent is never removed, and is recovered by lookup.
  - **An error of unknown outcome is never resent blindly** (#657): a 5xx, a reset connection, the
    SDK's timeout leave the intent `Pending`, so a retry days later — after the gateway forgot the
    key — runs its `recovery` first (PS1). Only a definite failure (`isDefiniteFailure`) is `Failed`
    and sent again under the same key, at any age: it moved no money.
  - **A replay past the key's retention is never sent by itself** (#658): the lookup is told when
    the pending attempt started (`lookup.attemptStartedAt`) and how old the key is
    (`lookup.keyAge`, from the first attempt), on the store's clock — the database's own on
    PostgreSQL, the same on every pod and after a takeover. A call that declares the key's replay — `recovery: OutboundRecovery.replayWithin(window)` or `lookupWithin(window, …)`, the gateway's
    retention (Stripe `hours(24)`, Adyen `hours(168)`) — sends
    again only while `keyAge + timeout` is below the window; past it, or with the age
    unknown, nothing is sent: `OutboundCallError.Unreconciled`, the execution held for an operator (#1843).
    Checkout.com keeps a key `hours(72)` but saves only a 2xx answer, so it runs a repeat after a 5xx again:
    a replay alone is no recovery there, look the payment up.
- **Guarantee:** P3. Assumptions: A7 (G3), A12 (retention), A15 (honest classification) and A16
  (the window at most the gateway's documented minimum, declared with `replayWithin` or `lookupWithin`
  wherever a resend relies on a replay — every call says its recovery, #795).
- **Boundary:**
  - Past both the gateway's retention and AGBoss's, a repeat is a new charge, unless the
    application's order row refuses it: keep a unique "paid" record per order, written in the
    `runOnce` transaction.
  - Look up by the merchant reference, which does not expire, not only by the key. A lookup that
    proves the payment never arrived may answer `notExecuted()` at any age (`OutboundRecovery.permanentLookup`); one
    that only replays the key declares `OutboundRecovery.replayWithin(window)`. After the refusal, a person decides (the gateway's dashboard,
    its reports, a webhook stored by your code).
  - A window longer than the gateway's real one, or a replay-only gateway's `notExecuted()`
    trusted as a `permanentLookup`, brings the second charge back (A16).
- **Proof:** `s15-key-expired-not-resent` — a pod killed with its answer in flight on a gateway with
  no lookup, the key expired before the takeover: the next pod is told the key's age and sends
  nothing; its sabotage (`s15-sabotage-replay-trusted-as-lookup`, the replay trusted as a lookup) pays twice, on SQLite and PostgreSQL;
  `s14-ambiguous-answer-reconciled` (PS1); `tests/app/outbound-call-key-age.test.ts` (the edge:
  `keyAge + timeout` one millisecond below the window resends, equal refuses; an instance
  two days ahead reads the same age); the times on every store, `outboundCallContract` → times, and
  on PostgreSQL's database time, agbossjs/postgres `tests/stores/outbound-call-times.test.ts`.
  `paymentGatewayChecklist` probes G3. Full example: `ps17` — (c) the late retry after a `502`
  and (d) the replay-only gateway's recovery past the recovery window asserted exactly once, as `ps6 …
  late` on every level; on the gateways' SDKs, `12-payment-gateways` → Checkout.com `ps17c` and
  Adyen `ps17d`.

### PS18. A partial capture

One authorization is captured in parts, for example one per shipment.

- **Wrong:** each capture keyed by its step: a second execution for the same shipment captures it
  again.
- **AGBoss:** a business key per capture, `capture:<authorization>:<n>`, with the amount in the
  request (so in the fingerprint). `n` comes from the application's ledger, in a fenced effect.
- **Guarantee:** P2, P3.
- **Boundary:** capturing more than was authorized is the gateway's check. The gateway must accept
  a key on the capture (G1 per operation).
- **Proof:** none in the core beyond the business key's own tests. Full example: `ps18`.

### PS19. A refund retried

The saga's undo, an operator and the customer's request may each refund the same payment.

- **Wrong:** a refund with no key, or with another key on each path: two refunds.
- **AGBoss:** every path refunds through an outbound call under one business key,
  `refund:<payment>:<n>`.
- **Guarantee:** P3. Assumption: A7.
- **Boundary:** two paths that build two keys make two refunds. One function should build the key,
  for every path.
- **Proof:** the outbound-call and business-key tests. Full example: `ps19`.

### PS20. A void and a capture race on one authorization

The customer cancels (void) while fulfilment captures the same authorization.

- **Wrong:** both act. The gateway refuses one, or a captured payment that the shop thinks it
  voided is never refunded.
- **AGBoss:** one business key for the authorization's outcome, `disposition:<authorization>`, with
  the action in the request. The second action is another fingerprint:
  `IdempotencyError.KeyConflict`, and its execution takes the other route (a refund after a
  capture).
- **Guarantee:** P2, P3.
- **Boundary:** without such a key, the gateway's own state machine decides (a void after a capture
  fails), and the application must handle its error.
- **Proof:** the business-key conflict tests. Full example: `ps20`.

### PS21. A redirect or 3DS flow: the browser retries

The customer submits the payment form twice, loads the return page twice, or the redirect and the
webhook both report the outcome.

- **Wrong:** each request creates or confirms a payment.
- **AGBoss:**
  - Creating and confirming the payment are outbound calls under the order's business key.
  - The execution pauses for the outcome. The return page and the webhook both answer that one
    pause, and the second gets `PauseError.Closed`.
- **Guarantee:** P2, P3, and the pause's contract.
- **Boundary:** read the outcome from the gateway (G6) in the step, never from the redirect's query
  string.
- **Proof:** none in the core beyond the pause and business-key tests. Full example: `ps21`.

### PS23. Two requests under one key at once

The gateway receives a second request with the same key while the first is still being processed.

- **Wrong:** two senders of one attempt, each sure the other is gone: a gateway that does not
  hold the second request until the first ends can charge twice.
- **AGBoss:** sends one attempt per claim (a compare-and-set). Two requests under one key at once
  happen only in A6's window (a send hung past its `timeout` plus the lease) or from another
  system.
- **Guarantee:** P3. Assumption: A6.
- **Boundary:** the gateway's own answer to a concurrent duplicate (some document a `409`, see
  [Payment gateways](Payment-gateways#the-ten-gateways)).
- **Proof:** the explorer and the fault suite stop such a send at its sender's fence on purpose.
  Full example: `ps23`.

## Found and fixed before 0.1.1

The 0.1.1 reviews found these races and fixed them before the release (#505, #508, #519, #657,
#658). Each
keeps a regression test in the core.

| # | Race | Fixed by |
| --- | --- | --- |
| R15 | Two executions with one business key both read a `Failed` (or dead-lease `Pending`) intent and both send a new attempt | A compare-and-set on status, attempt and attempt owner, in one fenced transaction |
| R16 | A concurrent call with the same business key and another amount joins the one in flight and gets its receipt | Joining only on an equal fingerprint; otherwise `IdempotencyError.KeyConflict` |
| R17 | Personal data and business keys in stored intents, results, failure texts and errors | Masking at write with the calling frame's policies (fails closed); business keys named by an HMAC handle |
| R18 | The lease released on a cancel while a step body that ignores its signal is still sending | A holder releases its lease only once the attempts under it settled |
| R19 | An expired lease renewed back to life after another pod acted on "expired" | Renewals check expiry; `leaseStateOf` closes an expired lease in the same atomic step |
| R20 | A lost completion (a superseded attempt) silently reported as sent | `OutboundCallError.Superseded` failing the step (#795) and `outbound-call.superseded` on the log |
| R21 | A gateway key built from unescaped parts: two calls share one key | The tenant and business key URI-encoded in `call.idempotencyKey` |
| R22 | A send that never returns holds the lease and the shutdown forever | Bounded by the call's `timeout` and the stop; then renewals stop and a takeover decides |
| R23 | A same-holder reclaim bumps the token, so an attempt still sending looks dead | A holder never yields its lease while an attempt under it sends (up to the call's `timeout` bound), so no reclaim moves the token under a live send |
| R24 | A replayed call whose result could not be stored returns a marker as the gateway's result | `OutboundCallError.ResultNotStored`, nothing sent, the marker never returned |
| R25 | An SDK error of unknown outcome (a 5xx after the charge, a reset, a client timeout) recorded `Failed` and resent with the same key: a second charge once the gateway forgot the key (#657) | Only `isDefiniteFailure(error) === true` is `Failed`; anything else stays `Pending` and is recovered first |
| R26 | A recovery not told how old the key is: on a replay-only gateway a resend after the key expired is a second charge (#658) | `lookup.attemptStartedAt` / `keyAge` on the store's clock; a replay's resend past its window is refused, nothing sent; every call declares its recovery (#795) |
