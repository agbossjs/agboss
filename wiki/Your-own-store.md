# Your own store

Any database can back an AGBoss application if its stores pass the contract suites the core's
in-memory and SQLite stores pass ([Several instances](Several-instances#writing-your-own-store-the-published-contract-suites-481)).
This page is for the author of such a store — agbossjs/postgres, agbossjs/mongodb and
agbossjs/redis are written this way. It covers:

- what each contract must do in **one atomic step**;
- why that step is what stands between a crash and a **double charge** or a **second owner**;
- how to get that step on SQL and on databases without SQL transactions;
- how to prove it with `storeConformance` (#526), and under real faults with `faultSuite` (#484).

A store imports what it is written with from **`@agboss/core/stores`** (#890): the contracts it
extends, every type their members name, the rows at a store's boundary an application never reads
(`OutboundCallIntent`, `OutboundCallClaim`, `OutboundCallState`, `OutboundCallLease`,
`OutboundCallLeaseState`, `OutboundCallStep`, `OutboundCallStatusQuery`) and the core's store helpers below — none of which the root
entry `@agboss/core` has: an application lists your store in `@Application({ providers })` and
injects the core's service `Idempotency`, never your class. Its records are
the core's own types (`Turn`, `NewTurn`, `TurnOutcome`, `Summary`, …): sign your methods with them,
never with local aliases, or your API report shows them as forgotten exports. Durations and amounts
come from `@agboss/core/units`.

## The two promises

Everything below serves two promises the framework makes to an application on several instances:

- **One owner at a time.** A tree is moved by the instance that holds its lease. An instance that
  froze, lost its network or died has its lease taken over by another, which continues the tree
  from its last checkpoint. The frozen one may wake up and keep going — a **zombie** — but it can
  no longer _do_ anything: every write it attempts carries its lease's token (`token`), and
  the store refuses a token that is not the lease's current one.
- **One effect per key.** A charge, a booking, a mail — a fenced effect (#500) or a call that leaves
  the system (#505) — is made once per key, however many times its step runs again. A replay
  returns the stored result; a zombie's attempt is refused.

Both hold only if the store makes certain checks and writes **one atomic step**. A store that checks,
then writes in a second step leaves a gap. A takeover in that gap gives two owners; two writes in
it give two charges. The contract suites race exactly those gaps, so a store with one fails them.

## What must be atomic, per contract

| Contract                                           | The operation                                                                   | What must be one atomic step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Without it                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ExecutionLeaseRepository`                         | `acquire`                                                                       | read the tree's lease, decide it is free (released, expired, never finished), write the new holder at `token + 1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | two instances both take a free lease: **two owners** move one tree                                                                                                                                                                                                                                                                                                          |
|                                                    | `requestCancel` (#909, #1117)                                                   | write the tree's cancel mark **on the tree's own fence row** (`agboss_tree_fences`, #1336, [ADR-0037](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row)) — the row of `(tenantId, rootExecutionId)`, never a child's; no lease row is needed or written (a tree cancelled before its first `acquire` has the fence row alone, so that acquire is token 1 and no takeover) — durably and once (a repeat keeps the first); **no lease operation writes the fence row**, so a root's `renew` never meets a fence check                                                                                                                                                                                                                                                                                                                                                                                                         | a cancel is acknowledged and a fencing store does not see it, or a lease write drops it: a holder charges after `app.cancel` resolved (a coordination store that keeps no fencing stores, as Redis, writes no mark itself: since #1152 and #1198 its `requestCancel` delegates to the durable lease store under `EXECUTION_ID_STORE`, which keeps the mark on its fence row) |
|                                                    | `isCancelRequested` (#1152)                                                     | read the tree's cancel mark from **the same row** `requestCancel` writes — `true` once any instance's `requestCancel` of the tree resolved, `false` for a tree never cancelled, another tenant's tree or a tree with no row; permanent like the mark, changes no lease. The recovery sweep reads it to end a resting tree whose cancel died before its record moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | a cancel that died after its request leaves its tree resting for good (a coordination store that writes no mark, as Redis, answers from the durable lease store under `EXECUTION_ID_STORE`, never from its own keys, and its constructor refuses a store that lacks `claimExecutionId`, `requestCancel` or `isCancelRequested`)                                             |
|                                                    | the mark's life (#1117)                                                         | **permanent**: no retention pass, release, retire, take or takeover lifts it — kept as the fence rows and the execution ids are (one per cancelled tree)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | a sweep that lifts it — by age, or once the root's lease is retired — lets a child of the tree still live, or one taken later, charge after the cancel                                                                                                                                                                                                                      |
| | `requestPause`, `requestCancel`, `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold`, `clearSteer` on an erased tree; `markErased` (#1604) | look at the tree's `erased_at` **first, in the mark's own write**, and refuse with `ExecutionError.Erased` once it is set — nothing written: no mark, no pause reason, no fence, no history row (with or without a `transition`), nothing pushed to a cluster. `markErased` is the only write an erased row takes: in its one write it clears the pause's reason, the pending directive and the framework's hold (`hold_reason`, `hold_build`, `held_at`, `lift_at`; never `hold_epoch` or `fenced_through_token`), and a cluster coordinator's `markErased` drops the reason and the hold it cached and keeps neither from a later push. The lease contract (`executionLeaseContract`, an erased tree's marks), the cluster lease contract and the erasure contract's late writers check it | an operator's free-text pause reason — a person's data — written back onto a tree already erased, a history row naming its actor and reason after the thread's history was erased, or an erased tree listed held for good (readiness `Degraded`, the hold policy failing on it every look) with no command that can clear it |
|                                                    | `claimExecutionId` (#591)                                                       | insert the execution id if **no** execution ever had it — by the id alone, whatever the tenant (a unique key); never delete it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | two instances minting one id both run, or a new tree takes a finished one's id: **one lease, one token, one step key space** for two trees — an idempotent write replays the other's result                                                                                                                                                                                 |
|                                                    | `renew`, `release`, `yield`, `reclaim`, `retire`                                | match the holder **and** the epoch, then write; `renew`, `yield` and `reclaim` only while the lease is live, `expires_at > now` (#534)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | a zombie renews or releases the new holder's lease: the new owner loses it mid-step; a holder renews a lease the rest of the system already gave up                                                                                                                                                                                                                         |
| | `recordSteer`, `markErased` (#1529, #1597) | `recordSteer` refuses, in its own write, a tree an unfinished erasure blocks — by the owner or thread the fence row keeps, or by those the steer names when the row has none or others (`ErasureInProgressError`) — and an erased tree for good (`ExecutionError.Erased`); `markErased` removes the tree's pending directive in the write that marks it erased. The lease contract (`executionLeaseContract`) checks both | an operator's free text outlives the erasure that should take it, or a directive recorded while the erasure runs reaches the agent after it |
| `FencedEffectRepository`                           | `runOnce`                                                                       | the lease check (held, at the key's token, not expired), the scope's high-water mark (raised to the token, a lower token refused), the key's stored result (replayed when there), the business rows, the result — **one transaction**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | a zombie's write lands after a takeover, or two calls each find no result: a **double charge**                                                                                                                                                                                                                                                                              |
|                                                    | the cancel check (#909)                                                         | in the **same transaction**, after the lease and the mark and — for `runOnce` — after the key's lookup (a stored result replays): if the key's tree has a cancel mark — the mark on the fence row of `cancelTreeOf(key)` (`rootExecutionId`, else the key's lease), so a child's key reads its root's row — and the key is not an undo's (`isCompensation`) throw `ExecutionError.CancelFenced.of(key)` before the work runs; read it so that a cancel racing the open transaction lands after it or the write is refused — for PostgreSQL and MongoDB the row to lock or to conflict on is the fence row, never the lease row, so the root's renewal is not held up by a child's open transaction (#1336; those stores follow in #1043) | a write after the cancel answered lands: a charge for a cancelled tree                                                                                                                                                                                                                                                                                                      |
| `OutboundCallRepository`                           | every fenced method                                                             | the same lease and mark check, in the same step as the read or the write of the intent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | a zombie records or completes an intent the new holder is about to send: **two sends**                                                                                                                                                                                                                                                                                      |
|                                                    | `saveIfAbsent`, `markPending` (#909)                                            | after the fence, the same cancel check: a new intent or attempt of a cancelled tree is refused, nothing recorded or claimed; `markCompleted`, `markFailed` and `findByKey` are not refused (they record what happened)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | an intent recorded or an attempt sent for a cancelled tree                                                                                                                                                                                                                                                                                                                  |
|                                                    | `markPending`, `markCompleted`, `markFailed`                                    | a compare-and-set on the state the caller read (status, attempt, attempt owner), one row changed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | two instances both resend: **a double charge**                                                                                                                                                                                                                                                                                                                              |
|                                                    | `leaseStateOf`                                                                  | read the other execution's lease and, if it expired at the token, close it (released, `superseded`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the holder renews in the gap and keeps sending, while this caller recovers and resends: **two senders**                                                                                                                                                                                                                                                                     |
| `FencedEffectRepository`, `OutboundCallRepository` | `markUndoBegun`, `relyOn` (#1621) | the same lease and mark check, never the cancel check; then the record of the business key (under either digest while the secret is rotated), the rule of the core over it (`undoMarkOn`, `relianceOn` of `@agboss/core/stores`) and what that rule says to write — **one transaction that locks the row, or one compare-and-set**. `relyOn` passes its `request` on to the rule: the execution is noted, or a visit of the maker's own one. The three facts (`undoState`, `undoBegunBy`, `reliedBy`) have a place of their own that no other write of the record touches; `runOnce` and `saveIfAbsent` / `markPending` refuse a marked record; the expiry empties a marked record (no request, no result, `expires_at` `NULL`) and never removes it | an undo and another execution that is given the effect miss each other: a payment **refunded under an order that goes on**, or refunded twice |
| `ChildExecutionQueueRepository`                    | `claim…`                                                                        | pick the next queued row and mark it claimed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | two workers run one child: **two owners**                                                                                                                                                                                                                                                                                                                                   |
|                                                    | `requeueIfClaimed` (#1892)                                                      | one conditional update of the row: only while it is `running` with this `claimedAt`, set it `queued` as of the time given and clear the claim; `false` with nothing written otherwise. **Never an insert or an upsert**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | a child whose tree ended and whose row was removed comes back and is run again: **paid work for an ended execution**                                                                                                                                                                                                                                                        |
|                                                    | `findOpen` (#1892)                                                              | the ids (`tenantId`, `executionId`, `rootExecutionId`) of the `queued` and `running` children of every tenant, by tenant and id, a page at a time with a cursor; never the `run` column                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | the children an instance left behind when it died while it ended their tree are not found: their rows stay                                                                                                                                                                                                                                                                  |
|  | `withdraw…IfQueued` with a `lease` (#1897) | the parent's lease row first, locked: held at exactly that token and not expired (yielded is held, no row is not), else `ExecutionError.Fenced` (`fencedRefusalOf`) whatever became of the child, and nothing changes; then the delete of a row still `Queued`. Given only when this store and the lease store declare one `static store.backend`. `childWithdrawalContract` proves it (`stores.childWithdrawal` of `storeConformance`: `{ childQueue, leases }`) |
|                                                    | `countByStatus` (#485)                                                          | count `Queued` and `Running` rows and the oldest `queuedAt` still queued, over every tenant — one read (not atomic with a claim: a scrape sees a moment)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | the autoscaler sees work that is not there, or none that is ([Metrics](Metrics))                                                                                                                                                                                                                                                                                            |
| `ExecutionRecordRepository`                        | `complete`, status moves                                                        | a compare-and-set from the expected status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | a lost update; two outcomes for one run                                                                                                                                                                                                                                                                                                                                     |
|                                                    | `builds.stampExecution` with a `leaseToken` (#1614)                             | the lease row has exactly this token, held and not expired, else `ExecutionError.Fenced` (no row too); then the insert and the move of the latest build. An erased tree is refused before a lost lease, but lock the lease row first and the tree's fence row second, as a fenced effect does, and read the time after both: in the other order the two can wait for each other. The token comes only when `static store` names the `backend` of the lease store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PausedExecutionRepository` (#935, contract v2)    | `resolve…`                                                                      | `Pending` **and** (`expires_at` absent or after `at`) — the deadline in the statement that records the answer, `at` the application's `Clock` — **and**, when the call names `seen` (the pause its `permitAnswer` was asked over: `app.resume` always does), the pause still that one (`isSeenAs`), then the answer and the pause's `closed` notice                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | an answer is recorded at or after the deadline: a late approval **charges** what the deadline had refused, or an answer permitted for the old assignees is recorded after a reassignment                                                                                                                                                                                    |
|                                                    | `decide…` (a channel's decision at once)                                        | `Pending` **and** (`expires_at` absent or after `at`) — the same condition as `resolve…`, so a decision at or after the deadline is the expiry's — **and** the pause still the one `seen` names (`isSeenAs`: an expiry's in-place reassignment during the first send makes the decision stale), then `Taken` with the answer, `Decided`; no notice (the pause was never sent). The core's `decideChange`                                                                                                                                                                                                                                                                                                                                                                                                                                                     | a channel's decision lands at or after the deadline, or after the pause was moved under it: an approval the deadline or the reassignment had refused is **charged**                                                                                                                                                                                                         |
|                                                    | `reassign…` (#946, #1307)                                                       | `Pending` and open at `at` (an expiry's, `due`: due at `at`), over the pause **as the caller planned it**: `seen` is **required** (trail length, assignees, deadline, `isSent`: `isAsSeen`; a change without one applies to nothing), under the **record's own** `escalationLimits.maxReassignments` and `maxExtensions` (narrowed by `to.limits`, what the destination target offers, never read from the caller's say or the application's configuration), and a deadline the change sets not past the narrowed `maxExpiresAt`; in place or the old pause closed `Reassigned` — the replacement made with `maxExpiresAt` and `escalationLimits` the smaller of the old pause's and `to.limits` — and the replacement inserted unsent, with its notices, in **one transaction**. The core's `reassignChange`                                                                                                                                                                                                                                                                                                                                                                                                                 | a reassignment planned against an outdated pause applies: it moves a pause an answer, another move or a send marked meanwhile; or it answers and moves one pause both                                                                                                                                                                                                       |
|                                                    | `cancel…`, `expire…`, `closeUntaken…`, `remind…`                                | each its own condition on the status read (`cancel…` at or after `expires_at` records `Expired`, `expire…` only at or after it, `remind…` once), the change and its notice in **one transaction**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | two closers both apply, or a close and no notice: a channel keeps buttons for a closed pause                                                                                                                                                                                                                                                                                |
|                                                    | `changeTimeout…` (#1307)                                                        | `Pending` and open at `at`, over the pause **as the caller read it**: `previousExpiresAt` (absent: none) **and** `seen` (trail length, assignees, deadline, `isSent`: `isAsSeen`), to a deadline after `at` or to none — earlier is as good as later — **and, when the record holds a `maxExpiresAt`, not past it (none is past any cap)**, under the record's own `escalationLimits.maxExtensions` count of `timeout-changed` entries; writes `expiresAt` (absent: none), `remindAt`, a `timeout-changed` trail entry (actor, the masked `reason`) and the `timeout-changed` notice in **one transaction**                                                                                                                                                                                                                                                                                                                                                                    | a stale read applies: a change permitted for an assignee who no longer holds the pause, a deadline worked out on the wrong calendar, or the limit passed                                                                                                                                                                                                                    |
|                                                    | `markSent…`                                                                     | `isSent` whatever the status; only when it was false, `opened` (listeners), then — when the pause was changed in place meanwhile (an expiry's reassignment during the first send) — `reassigned` (channel and listeners), then — when the pause closed meanwhile — `closed` (channel and listeners), then `answerNotTaken` for a closed-untaken answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | a cancel during `send` leaves the channel's buttons on                                                                                                                                                                                                                                                                                                                      |
|                                                    | `closeUntaken…` (`closedFirst`)                                                 | a close that is not taken (the pause is already closed) changes nothing but `closedFirst { resolution, resolvedAt }`, written once, by the first close; a later close never overwrites it — the late `closed` notice from `markSent…` reads the reason and the time from it, never from the not-taken close                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a pause decided by its deadline is told `answered` at a later human answer's time, or the reverse: a channel shows the wrong outcome                                                                                                                                                                                                                                        |
|                                                    | `claimNoticesDue`, `ackNotice`, `renewNotice`, `retryNotice`, `setAsideNotices` | one mailbox per (pause, recipient): a claim under a fresh token until `at + claimFor`; the other four check the token (`ackNotice` and `renewNotice` also `until > at`; `renewNotice` moves `until` to `at + claimFor`, never earlier, and never revives a lapsed claim)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | a zombie's late ack drops a notice never delivered; a stuck receiver holds another pause's; a receiver that runs past the claim is called again beside itself                                                                                                                                                                                                               |
|                                                    | `noticeOnce…`, `deleteByResolvedAtBefore`                                       | `noticeOnce…` appends unless the pause already has a notice of that kind (only when `isSent`); the delete keeps a pause with a live mailbox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a re-run pass writes `joinFailed` twice; a pause is removed with its notices undelivered                                                                                                                                                                                                                                                                                    |
| `CostLedgerRepository`                             | `saveAll` (#727, #771, #817)                                                    | refuse anything but a `LedgerEntry` first (`assertLedgerEntries`), then insert each entry's `ledgerId` with its `madeAt` if absent **and** add the inserted ones' cost to every counter — after reading the pruning mark in the same step, refusing (`StoreError.LedgerEntryExpired`, nothing added) an entry made before the mark that is not held                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | a retried save adds an entry twice, or a lost answer retried after its entry was pruned **counts the spend twice**                                                                                                                                                                                                                                                          |
|                                                    | `deleteByMadeAtBefore` (#771)                                                   | raise the pruning mark (never lower it) and delete the entries made before it, atomically against a save — a save that read the old mark finishes first, or sees the new one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | a save that read the old mark inserts an id the prune just deleted: **counted twice**                                                                                                                                                                                                                                                                                       |
| `ExecutionTreeRepository`, `MeshRequestRepository` | `saveIfAbsentInTree`, `saveIfAbsent`                                            | insert if no row has the key (a unique key)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | a request retried on another pod runs twice                                                                                                                                                                                                                                                                                                                                 |
| `A2ATaskRepository` (#807)                         | `saveIfAbsent`, `saveMessageIfAbsent`                                           | insert the task and its first message only if no message has the key `(tenantId, ownerId, messageId)` — both or neither, in **one transaction**; a taken task id saves nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | a resent A2A message on another pod is accepted twice: **two executions of one task**                                                                                                                                                                                                                                                                                       |
| `A2ATaskRepository` (#824)                         | `list`, `static store` (#825)                                                   | `totalSize` counts every task the query's filters match (`statusAtAfter` too), whatever the page token; the backend declared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `ListTasks.totalSize` is a page's count; beside shared leases the application does not assemble (`[a2a.task-store-not-shared]`)                                                                                                                                                                                                                                             |
| `A2ATaskRepository` (#960)                         | `deleteExpired`, `compareAndSetStatus`                         | the sweep also removes a message whose task is gone once its `savedAt` is before the cutoff (a follow-up saved while its task was removed) — never a direct message's claim (`DIRECT_MESSAGE_CLAIM`, no task by design); a status key the store does not know comes back as written, never dropped                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | an orphan message row stays for ever, and its id reads as accepted before; a sweep of the claims lets a resent direct message run again; a later core's status field vanishes silently                                                                                                                                                                                      |
|                                                    | `compareAndSetStatus`                                                           | write only at the expected `version` and never over a terminal status, in the write's own statement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | a stale writer's late `WORKING` overwrites `COMPLETED`; a task reads as running after it ended                                                                                                                                                                                                                                                                              |
| `RateLimitRepository`                              | slots, windows, pauses                                                          | count and take under one lock                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the limit is exceeded under load                                                                                                                                                                                                                                                                                                                                            |
| `ExecutionAuditLogRepository`                      | `save`                                                                          | an append, read back as it was                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | an operator cannot tell a zombie from a takeover — no atomicity with the lease is needed                                                                                                                                                                                                                                                                                    |
| `ExecutionStreamRepository` (#1613)                | `appendBatch`, `readAfter`                                                      | one transaction: refuse an erased tree (`ExecutionError.Erased`), give the next sequences, trim the ring buffer, set the head; `readAfter` reads the erased check, head and events in one step | two writers of one tree get one sequence, or a late writer's text outlives an erasure — `executionStreamContract` races writers across two instances and the erasure contract freezes one |
| `ExperimentRepository` (#1665)                     | `create`, `replace`, `pin`                                                      | `replace` writes only while the stored `version` is the expected one and keeps it as `version + 1`, in one step; `pin` keeps the first writer's answer for a key and returns it, so two instances routing one thread learn one variant| two writers of one version both win, or a pin of a key is answered twice differently |
| `ReflectionRollupRepository` (#1664)               | `recordRunDelta`, `recordFeedbackDelta`                                         | `assertReflectionWrite` first; then one transaction: refuse an erased tree, or one marked as being collected ([#1689](#ended-trees-fence-rows-holdsdataof-1689)) (`ExecutionError.Erased`), and keys an unfinished erasure blocks (`ErasureInProgressError`: the tenant, the owner and thread of the tree's fence row and those of the sample); insert `(tenant_id, execution_id, run_phase)` `ON CONFLICT DO NOTHING` and stop when it was there (a feedback has no such row; `run_phase` is up to 78 characters, a pause's name of up to 64 after the colon: a narrower column refuses real pauses or takes two for one); read the bucket under a lock, add the delta with `addedMetrics` (it caps sums and names), write it; insert the sample and trim its ring, the samples of one `(tenant_id, workflow, bucket_kind, experiment_id, variant_id, is_shadow)`. The scope `primary` of a read selects the rows with no experiment and those whose `variant_id` is `control`, `include-canaries` every row that is no shadow, `shadow-only` the shadows. Counters are 64-bit, names compare by their bytes (`COLLATE "C"`). The primary key is `(tenant_id, bucket_start_ms, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow)` | a retried or taken-over run is counted twice, two instances lose each other's counts, a ring overshoots its size, a canary's samples push out the primary ones, an hour and a day of one midnight merge into one row, or a sample of a person is written behind the erasure that just passed the table |
| `ReflectionRollupRepository` (#1664, scores) | `claimScore`, `settleScore` | `assertReflectionScoreClaim` / `assertReflectionScoreSettlement` first; then one transaction. Both refuse an erased tree and keys an unfinished erasure blocks (the claim's owner and thread; at the settlement those of the row). `claimScore` also refuses a tree marked as being collected; `settleScore` only changes a row that `holdsDataOf` answers for. `claimScore`: insert `(tenant_id, execution_id, judge_hash)` as `claimed`, or take over a `claimed` row whose `claimed_until <= claimedAt`, with the new claim id and one more attempt; a `claimed` row of this very claim id is its holder's, still at work: the new `claimed_until` and `expires_at`, no attempt more; any other row stays and its state is the answer. `settleScore`: lock the row; `false` and nothing written unless it is `claimed` by this claim id; write the state, verdict and cost (`released` deletes the row) and add the delta, which any of the three states may bring, to its bucket in the same transaction | two instances pay for one verdict, a holder that was taken over counts its verdict beside the new one's, or a verdict on an erased person's run comes back |
| `ReflectionRollupRepository` (#1664, score requests) | `claimScoreRequest`, `updateScoreRequest` | `assertReflectionScoreRequestClaim` / `assertReflectionScoreRequestUpdate` first; then one transaction. `claimScoreRequest`: insert `(tenant_id, request_key)`, or take it over with the new claim id when it has no report, its `request_hash` is the same and `claimed_until <= claimedAt`; what was spent stays with a take-over. Any other row stays, and its hash and report are the answer. `updateScoreRequest`: `false` and nothing written unless the row is held by this claim id | a request repeated after a timeout pays for a second batch, or a take-over starts with a fresh budget |
| `ScheduleRepository` (#1615) | `declare`, `claimDue`, `reserveFire`, `commitEvaluation`, `holdReservation`, `giveUpReservation`, `pause`, `resume`, `eraseData`, `holdsDataOf`, `readmitTenant` | one transaction each: read the row, check the claim's token (or the build's sequence, and that the tenant is not marked erased), write the row where its token is still the one read, and move the token; the ledger row of a fire is inserted in the commit's transaction, a conflict leaves it as it is | two instances evaluate one schedule, a slot fires twice after a crash, an operator's pause is lost, or an erased tenant's schedule fires again |

`ExecutionStreamRepository` (#1613) is the stream of an execution tree's events (text deltas, tool calls, pauses, the end), kept so that any instance reads it from any `afterSequence` cursor. It needs the same atomicity as the other payload stores: its write looks at the tree's `erased_at` inside its own transaction, so it lives on the lease store's database (`SqliteExecutionStreamRepository` ships; `storeConformance({ stores: { executionStream } })` runs `executionStreamContract`, and `erasure` proves the rows of both its tables go). `watchTree` is optional: polling on the `Clock` is the floor.

`ScheduleRepository` (#1615) keeps a row per `@Schedule` and a ledger of the slots that fired. A claim is a token, and every write of the row moves it but `reserveFire` and `giveUpReservation`: a pause, a changed definition, a commit and an erasure end the evaluation under way, whose writes then answer `claim-lost`. So the holder of a claim writes only while its token is still the row's; a pause that leaves the token as it was can be written over by a reservation, and the operator never learns of it. The token is no revision of the row: a write that compares the token alone (`WHERE claim_token = ?`) takes away a reservation that came after its read, and then no row names a root that is in the queue. Lock the row, or compare a revision of your own that every write moves. The time is the store's own (`StoreClock`): `claimDue` holds a schedule for `holdFor(schedule)` and answers `claimedAt`, which the evaluation takes for now, and `claimedUntil`, the end of the claim. `holdsDataOf` answers for the ledger: a slot that fired names the tree it started, so that tree's fence row stays until the fire goes ([below](#ended-trees-fence-rows-holdsdataof-1689)).

`reserveFire` writes the slot, the execution id and the tenant **before** the root is enqueued, so the next claimer of a crashed instance finishes that slot under that id instead of choosing another. It also writes `skipped`, the slots that look passed over, by reason: keep it as given, through every declaration, until the reservation is settled, and leave it as it is when the same fire is reserved again. After a change of the cadence nobody can count those slots a second time; whoever settles the reservation tells them, so `declare` does not answer them as `dropped`. The keys of `skipped` are not yours to know: keep a reason you have never seen. `next` is where the schedule goes on after the slot: write its `nextFireAt`, `nextSlotAt` and `search` with the reservation, an absent field as none; without `next` the row stays where it was. A reservation never goes in silence: `reserveFire` of another slot and a `commitEvaluation` that neither fires it nor names it in `givenUp` answer `reservation-open`. It is due whatever became of its schedule since — paused, disabled, moved to another tenant —, until it is settled; `holdReservation` leaves a paused schedule's to whoever lifts the pause. `giveUpReservation` writes `isGivenUp` on it, under the claim, before the framework cancels its execution: from then on `reserveFire` answers `reservation-open` for that id too, `holdReservation` answers `nothing-to-hold`, and neither a pause, a resume, a declaration nor the next claim takes the mark away; only the commit that names it in `givenUp` ends it. A store that loses the mark lets a claimer that stalled cancel a run that others have fired since. `declare` loses no slot either: the first that had come goes to `passedSlotAt` when the cadence changes, and is answered as `dropped` when the schedule stops, each time with `{ until, cadence }` — your time of the declaration, and the cadence the row had — as `passedRest` or `rest`: that is how the scheduler counts those after it. It writes over a higher build's row only when that build is in `rolledBack`, and then sets `takeover`; it answers which rows it took and which it refused for an erased tenant. `resume` leaves `resumed` on the row, which the next evaluation reads and clears. A tenant's erasure marks the tenant in a collection of its own, so a tenant that had no schedule yet gets none either ([Erasure](Erasure)). The rules of a row are in the contract (`scheduleContract`): run it with `storeConformance({ schedule })`.

Do not write these rules a second time: `@agboss/core/stores` exports the functions that the built-in stores run. Each reads and writes through the `ScheduleTables` you give it, at once, and answers what its method answers; so read before it what it asks for:

| Method | Step | Lock and read before it |
| --- | --- | --- |
| `declare` | `declareSchedulesStep` | **all** rows of the application, the mark of every definition's tenant |
| `claimDue` | `claimSchedulesStep` | the application's rows; one that another transaction has locked may be left out |
| `reserveFire` | `reserveScheduleStep` | the row, what the ledger says of `fire.slotAt` |
| `commitEvaluation` | `commitScheduleStep` | the row; with `fired`, the fence of the tree `fired.executionId`, for the reservation's tenant and for the schedule's |
| `giveUpReservation` | `giveUpScheduleStep` | the row |
| `holdReservation` | `holdScheduleStep` | the row |
| `pause` | `pauseScheduleStep` | the row |
| `resume` | `resumeScheduleStep` | the row |
| `nameActive` | `nameActiveScheduleStep` | the row |

When `pause` or `resume` is given `expectedTenantId` (`resume`'s options), compare it with the row's `tenantId` in the same atomic step, before `erasedAt`, and answer `"unknown"` when it does not match: a deployment that moved the schedule between the caller's read and the write then leaves the moved schedule untouched and leaks nothing about its new tenant.

`declareSchedulesStep` takes a row you left out for a new schedule and writes over it.

`erasedScheduleRow` is the row after a tenant's erasure, `isScheduleWaiting` what `countDue` counts, and `isScheduleClaimable` what a claim may take. They are pure: `now` is an argument, and it is your database's time. The transaction and its locks are yours: lock and read, run the step over what you read, then write every `ScheduleRow` it saved and every fire, and commit all of it together. A step over rows that were not locked decides nothing, for another instance may have written them since.

Two things a row's lock does not give you:

- **What is not there cannot be locked**: a schedule declared for the first time, the mark of a tenant that is not erased, the fence of a tree. A declaration that sees no mark, and inserts its row after the erasure has ended the rows it found, gives an erased tenant a schedule. Take a lock that needs no row, in the declaration and in the erasure alike. PostgreSQL: `pg_advisory_xact_lock` on the application and on the tenant. MySQL: a lock row for each, made first with `INSERT … ON DUPLICATE KEY UPDATE` (`GET_LOCK` belongs to the connection, not to the transaction). MongoDB: a transaction in which both sides **write** the same document of the tenant (to read it is not enough), run again after a write conflict; so the mark is a field of that document, not its existence. A declaration may name several tenants: take the application's lock first, then the tenants' in one sorted order, or two declarations wait for each other. A unique violation on a new schedule means that another instance made it first: run the step again.
- **Without row locks, compare a revision of your own.** Every save moves it, those of `reserveScheduleStep` and `giveUpScheduleStep` too; write a row only where the revision is the one you read, and run the whole step again when it is not. `claim_token` does not do, because these two leave it as it is; the contract's races fail such a store.

The root queue has the other half: `RootExecutionQueueRepository.enqueue` of a root with `enqueueUntil` answers `late` and writes nothing once the store's own time has reached it. Read that time inside the transaction, after its locks, and look for the row itself (`replayed`) and for its slot (`slot-taken`) first. `enqueueUntil` is compared and never stored.

The audit log is never written inside a lease's transaction: the framework writes the row after the
move it records. So it may live on any backend. So may rate limits and the child queue.

Its sweep, `deleteExpired(cutoff, isEnded)`, removes the rows older than `cutoff` only of the trees `isEnded` answers `true` for (ask it once per tree, before its rows go): a takeover reads the hand-over rows of a live or paused tree to charge the passes the previous holder lost, so those rows are never removed, whatever the TTL.

`completeUnlessInterrupted(turnId, outcome, context, lease)` (`ExecutionRecordRepository`) records the finish of an execution. In the
transaction of the write, refuse it (`false`, nothing written) when the execution carries a stop or cancel mark, when its record
has ended already, or when its lease row carries another token than `lease`, or that token under another instance (#1850).
Without the last two an instance that stalled right before the write records `answered` over an execution that another instance
has undone. Read the lease row so that a take of the lease waits for the write or conflicts with it (`FOR SHARE`; in MongoDB a
write to it in the same transaction). An execution without a lease row is not refused, and no clock is read. The record contract
checks the ended record; for the lease, copy the cases marked #1850 of `tests/infrastructure/finish-over-mark.test.ts`.

`completeUnderLease(turnId, outcome, context, lease)` records an execution that failed, was cancelled or was stopped. It compares the
lease and the record in the same way, in its own transaction, and answers which refusal it was: `RecordEnd.LeaseLost` when the
lease is another's (asked first), `RecordEnd.AlreadyEnded` when the record has ended, else `RecordEnd.Written`. It does not look at
the stop and cancel marks: this write carries them out. The core removes what is left of an execution after `AlreadyEnded`, and
nothing after `LeaseLost`, so do not answer one for the other.

`deleteIdleThreads(cutoffs, isEnded)` (`ExecutionRecordRepository`) is the sweep of `@Memory({ ttl })` (#1303): `cutoffs` maps a workflow name to the time before which its idle threads go. A thread's activity is a record written or completed (keep `last_active_at` on the thread, written in the same transaction as the record), and the newest one counts: **never move it back**, so set it to the greater of its value and the new time (`GREATEST(last_active_at, $1)`, `$max`) — an instance's clock may be behind, and a shadow replay writes past turns at their own time (#1609). In one transaction per thread remove its records, summaries and the pause answers of its runs; keep the thread row and its owner as a tombstone (`is_swept`; cleared only when the owner creates the thread again: `createThread` of a swept id refuses any other caller, or one naming no owner, and `append` to a swept thread is refused; `threadOwner` reports `isSwept: true`, and the core treats such a thread as new for its owner), so no other owner can ever take the id and read what anything else still keyed by it holds — a thread with no owner goes whole. Do it but only if no record of it is `running`, `paused` or `queued`, none of its runs is one `isEnded` does not answer `true` for (ask once per run, before the removal), no record of it that is not `written` was created since the cutoff, no row of its status history (`statusHistory`) has an `at` since the cutoff — a run that waited longer than the `ttl` and ended an hour ago has an old record and a new row; a `written` record makes no row — (`last_active_at` of a thread a store up to 0.1.3 wrote may have been moved back; the contract cannot plant such a row, so test it in your own suite), and it is still idle past the cutoff when the transaction starts. A `written` record (a past turn, never run) keeps no thread. Return how many threads went; a bounded batch per workflow per call is fine, the next look takes the rest.

### The limits of a thread (#1661)

`pruneThreadTurns(tenantId, threadId, limits, compactions?, isPinned?)` (`ExecutionRecordRepository`) brings a thread within
`@Memory({ keptHistory })`. Every store decides it by the same functions of `@agboss/core/stores`. Call `assertKeptLimits(limits)` first, before anything is read or removed: it refuses
with a `RangeError` what is no limit. Then:

1. For each of `compactions` (`{ memory, summaries, isSkipped? }`) remove all but the newest `summaries` summaries of that memory, and
   every summary of a memory that is none of them.
2. Read the thread's records newest first as `{ status, isReadable, bytes }`: `isReadableTurn(turn)` and `storedTurnBytes(turn)`. The
   size is that of the JSON texts `JSON.stringify` writes, not of your columns (`jsonb` and BSON print or keep it differently):
   write it to a column of its own whenever the record is written or completed, and fill it for the rows that are there.
3. `turnsPastLimits(rows, limits, summaryBytes)` names the records to remove, oldest first; `summaryBytes` is the sum of
   `storedSummaryBytes(summary)` over the summaries left of the thread, of every memory. Of these keep each readable record that a
   compaction without `isSkipped` has not covered yet (it is newer than the newest record its summaries cover): it stays over the limits. Read what
   is covered in the same transaction as the records, so a summary another run writes meanwhile is seen or waits.
4. Remove each one, with the pause answers of its run, in a transaction that checks that it is still not `running`, `paused` or `queued`.
   Every other status goes, `written` too (a past turn an eval case wrote, never run; its `runId` may be `null`): a list of the ended
   statuses that leaves it out keeps such records for ever. Ask `isPinned` before it.
5. Answer `{ removed, unsummarised }`: `unsummarised` counts the removed readable records that some memory of `compactions` had not
   covered; only an `isSkipped` one leaves any.

`addSummary` decides in the insert's own transaction, serialised by thread and memory: when `toTurnId` or `firstNewTurnId` names a record
that is gone or already covered by a summary of the same memory it writes nothing and answers `undefined`. `before` answers `[]`
and `turnNumber` 0 for a record that is gone. `threadPruningContract` has a case for each.

## One transactional backend (#526)

A fenced effect checks the lease **in its own transaction**. An outbound call's `leaseStateOf`
closes a lease **in the same step** as it reads it. Both are only atomic when the lease row and the
effect's rows are in **one database**. A PostgreSQL fenced-effect store reading leases kept in
Redis can only check them, then write — the gap is back.

So every fencing store declares where its rows live, and assembly compares the declarations:

```ts no-check: a fragment of a store class — the stores of agbossjs/postgres declare it so
export class PostgresExecutionLeaseRepository extends ExecutionLeaseRepository {
  static override readonly store: StoreDescriptor = { backend: "postgres" };
  // …
}

export class PostgresFencedEffectRepository extends FencedEffectRepository {
  // `runInTransaction(key, work)` calls `work()` — handed no transaction — inside its ambient one:
  // the connection's `requireTransaction()` (#1317c) gives the repositories the guarded handle
  // a unit runner finds its lease store by this backend too (#825)
  static override readonly store: StoreDescriptor = { backend: "postgres" };
  // …
}
```

- **`static store`** (#825: one `StoreDescriptor = { backend, leaseCheck? }`, in place of the
  separate `backend`, `leaseCheck` and `leaseRepository` statics): `backend` is `"<kind>"` or `"<kind>:<database>"`. The built-in stores declare
  `"in-memory"` and `"sqlite"`. Stores on a second PostgreSQL database declare
  `"postgres:billing"`. Two stores share a transactional backend exactly when they declare the same
  text.
  A history store adds `sweepsByWorkflow: true` ([below](#a-history-store-sweeps-by-workflow-1318)).
- **Assembly** compares each listed fenced-effect or outbound-call store with the application's
  lease store (the listed one, else the in-memory default):
  - two backends fail with `[application.store-backend-mismatch]`, naming both classes and both
    backends, and what to list instead: a lease store on the fencing store's backend (the core's
    SQLite one for `"sqlite"`, else "a lease store declaring backend
    `"postgres:billing"`"), or a fencing store on the leases' backend (#539);
  - a store that declares none (the fencing store or its lease store) fails with
    `[application.store-backend-undeclared]`;
  - two listed stores of one fencing contract, or two lease stores, fail with
    `[di.ambiguous-implementation]`, naming both with their backends — at assembly, not at the
    first call (#539).

  Every violation of the layout is reported at once.

- **The records store** (`ExecutionRecordRepository`) names its backend too (#1614): with the lease store's text, the store proves the lease in
  the transaction that records a build. One that names none still starts, but `agboss check` and the start warn
  `[application.records-backend-undeclared]` — a holder that lost its lease can still write its build — and `storeConformance` fails.
  A records store whose leases are on another system names its own backend: no warning, and the lease is checked in the holder's process.
- **The opt-out** is `leaseCheck: LeaseCheck.WithoutDoubleChargeProtection` in `static store`, and its name
  says what it gives up: the lease is read outside the write's transaction, so a holder whose lease
  was just taken over can still write. Such a store is not checked, and it must say why: `leaseCheckReason: "…"` beside it in `static store` (non-empty) —
  without one, assembly fails `[application.lease-check-not-atomic]` (exit 3). Every start then warns
  `[application.lease-check-not-atomic]` with the reason, which is an error under `language: { warnings: error }`;
  `agboss describe` prints it, and P2 and P3 do not hold on that store. Such a
  store is **not conformant for fencing**: it gives no double-charge protection and must never back
  payments. `storeConformance` proves only what it does not give up
  ([An opted-out store and `storeConformance`](#an-opted-out-store-and-storeconformance-543)).
- **Not bound:** rate limits, the child queue and the audit log. `@agboss/redis` keeps
  **coordination** stores: leases, rate limits, the queue ([Running-on-Redis](Running-on-Redis)). Under
  `@ClusterStorage` the database's lease row stays the authority for the fence, so the database's
  fenced-effect and outbound-call stores work beside Redis leases.
- **An unlisted default fencing store** (the in-memory one beside listed SQLite leases) is not an
  assembly error, so an application that never uses fenced effects need not list one. Its first
  call fails with `IdempotencyError.StoreMismatch`.

### The connection is not listed

A store's connection (`PostgresConnection`, `SqliteConnection`, your pool class) is created by the
application's container the first time a store needs it, once per instance. It need not be in
`providers`, not even when `Idempotency`, or a component that injects the store's own class,
reaches it through a workflow: the workflow's graph check treats an unlisted class under an
infrastructure implementation as its own registration (#526). A dependency of your store that is an
`InjectionToken` (a value) must still be provided.

## A history store sweeps by workflow (#1318)

`ExecutionHistoryRepository.deleteExpired(cutoff, cutoffsByWorkflow?)` removes a record that ended before `cutoff` (the
application's `retention.executionRecords`) **or** before the cutoff of its workflow, by the record's `workflow.name`, when
the map has one (a `@Workflow({ historyTtl })` shorter than the application's retention). It never keeps a record longer
because of the map, never removes one that is paused or running, and gives the number removed. In SQL, in one transaction:

```sql
DELETE FROM execution_history WHERE ended_at IS NOT NULL AND ended_at < :cutoff;
-- for each entry of the map
DELETE FROM execution_history WHERE workflow = :workflow AND ended_at IS NOT NULL AND ended_at < :workflow_cutoff;
```

A store that ignored the second argument would keep personal data past the time its workflow declares, and nobody would
see it. So the store says that it reads it, `static store = { backend: "postgres", sweepsByWorkflow: true }`: an application
with a workflow that keeps its history shorter than `retention.executionRecords` does not assemble on a store that does not,
`[store.history-ttl-unsupported]`, and `executionHistoryContract` fails both a store that does not declare it and one that
declares it and does not do it.

## The key's rules: use the core's helpers

An idempotent write's or an outbound call's key is made by the core's `Idempotency` from the step it is called in (a component never makes one; `effectKeyOf(executionContext, name, { businessKey, fingerprint })` is exported by `@agboss/core/stores` for store authors only) — an `EffectKey`, marked by a private member (#825): neither a
literal nor a spread copy compiles as one, and a key the framework did not make is refused at run
time. Your store's own tests make one with `effectKeyForTesting(fields, changes?)` of
`@agboss/core/testing/contracts` — `effectKeyForTesting(key, { token: 2 })`, never a spread. A store keeps a few rules about it,
and `@agboss/core/stores` exports each one (#526 AC5, #890). Don't copy them:

| Helper                                           | Use                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assertEffectName(key.name)`                     | at the entry of every fenced method, before any statement: `IdempotencyError.InvalidName` for a key built by hand with a name that is not 1–100 of `[A-Za-z0-9._-]`                                                                                                                                                                                                                              |
| `assertBusinessKey(key)`                         | beside it (#538): `IdempotencyError.InvalidKey`, naming the rule, for a key built by hand whose business key is not a key's text (`keyTextRuleOf`)                                                                                                                                                                                                                                               |
| `fingerprintErrorOf(key)`                        | beside them for an idempotent write (#825): `IdempotencyError.FingerprintRequired` for a business key with neither a `fingerprint` nor `withoutFingerprint: true` (the base class's `runOnce` checks it before `runInTransaction`)                                                                                                                                                               |
| `effectKeyIdentityOf(key)`                       | where the key's row is: the scope, the step's idempotency key and the name, or, with a business key, the tenant, the name and the business key — one text, a key-value store's row key                                                                                                                                                                                                           |
| `storedKeyFactsOf(key)`                          | what the row keeps of the key: its fingerprint and its step                                                                                                                                                                                                                                                                                                                                      |
| `replayWriterOf(key, stored)`                     | what the outcome of a replayed `runOnce` says of the writer: spread it into the outcome. It gives `replayedFromOf` below as `replayedFrom`, or `isWriterUnknown: true` for a row under a business key that names no step, which an undo then leaves to a person (#1621) |
| `replayedFromOf(key, stored)`                    | on a row found for the key: another fingerprint under a business key is `IdempotencyError.KeyConflict` (never a replay) — during a rotation the previous idempotency secret's (`key.previousFingerprint`, #825) is the same one, so store `key.fingerprint` only; a row another step wrote is named as `replayedFrom`. It takes a row's `null`s and checks a stored step: a row is never trusted |
| `pendingOutboundCallOf(key, intent, recordedAt)` | the record `saveIfAbsent` writes: the intent, `Pending` under the key's lease and token, its business identity                                                                                                                                                                                                                                                                                   |

## The rules every store keeps the same (#1324)

Four pure functions of `@agboss/core/stores` hold the rules a store of the core and a store of your
own must not restate: `transitionOf(next, last, at)` (the status-history row a status change makes,
or `undefined` for a repeated or ignored one), `recordTransitionOf(thread, turnStatus, last,
context)` (the change a record's status write makes; `turnStatus` is an `ExecutionRecordStatus` or a
`TurnStatus`), `statusPageOf(query, read)` (a page of `findByStatus` from a read of `limit + 1`
records, with its cursor) and `replacementPause(pause, replacement, at)` (the pause that takes
another's place, from a `PauseReplacementInput`). On SQLite, the ambient transaction of a `runOnce`
is `connection.requireTransaction()` of the `SqliteConnection` your repository was given.

**A pause store keeps no rule of its own either.** `PausedExecutionRepository` is a set of compare-and-sets, and the
rules are pure functions of `@agboss/core/stores`: `decideChange`, `resolveChange`, `cancelChange`, `expireChange`,
`closeUntakenChange`, `remindChange`, `markSentChange`, `reassignChange`, `timeoutChange` and, for
`noticeOnceByTenantIdAndPauseId`, `onceNotices(pause, kind, facts, at, recipients)` — each takes the record you read
(under a row lock, in a transaction, or by a conditional write that checks what you read) and returns a `PauseTransition`
(`{ pause, notices, inserted? }`) or `undefined` when its condition does not hold — with `isOpenAt`, `isDueAt`,
`isWithinCap`, `reassignedPause`, `openingNotices` and `inFirstSendNotices` beneath them. Write the record and the planned
notices in one transaction; never restate a condition, a limit or a notice. A pause's times are **`Date`s in the
contract** (`PauseRecord`, its chain of custody, `PauseNotice`, `PauseMailbox`, `PauseSeen`, the scans' keyset, the answer
log's `PauseAnswerRecord`) and **ISO 8601 text only in your raw columns and JSON**:

- Write `date.toISOString()` into every text column and JSON, and bind a `timestamptz` parameter only as a `Date` on a
  column of that type. A `Date` passed to a driver for a _text_ column is formatted in local time with an offset
  (`2026-01-05T11:00:00.000+02:00`): the column stops sorting by instant and a later compare-and-set fails for ever. A
  BSON `Date` and a text must not sit in one MongoDB field either: a sort over both orders every date before every text.
- Read a text back with `instantOfText(text, field)`: it accepts exactly what `toISOString()` writes (four-digit year,
  milliseconds, `Z`) and throws `StoreError.UnreadableRecord`, naming the field and never the value, for any other
  spelling — a row another version, a migration or `psql` wrote with an offset or without milliseconds is unreadable,
  never an Invalid Date and never a time read in the process's zone. `pauseRecordOfJson` and `pauseAnswerRecordOfValue`
  already do it for the JSON they are given.
- Refuse an Invalid Date (`new Date(NaN)`, or a date outside the years 0000-9999: its `toISOString()` is the six-digit `+010000-...` form `instantOfText` refuses) **before you write anything**: `assertPauseInstants(pause)` over the record you
  are about to keep (`assertPauseAnswerInstants(answer)` over a `PauseAnswerRecord` of the answer log), `assertValidInstant(at, "at")` for a time you are handed. It throws `StoreError.UnreadableRecord`
  (kind `unreadable-record`) naming the field, never the value — the error the contract already uses for a time that cannot
  be kept or read back; its message says that an Invalid Date was given and nothing was written (`isInvalidDate`), so it is
  not read as a row to repair. Do the same in the mailbox operations (claim, acknowledge, renew, retry, the stale set-aside)
  and when a paused run is saved (`pending[].expiresAt`). `JSON.stringify` writes an Invalid Date as `null` (a row nobody can read again) and `toISOString()`
  throws `RangeError`; the exported transitions throw the same error for an Invalid `at`, deadline or notice time. A call
  that is refused rejects with it and leaves nothing written; the conformance suite checks it. A scan that finds a pause
  without the time it scans for (a stored record the contract says always has it) fails the sweep loudly too.
- Compare two times with `sameInstant` / `isBefore` / `isAtOrBefore` of `@agboss/core/stores`, never with `===`, `!==`
  or `<` / `<=` (two `Date`s of
  one instant are different objects, so a "still the deadline I read" check would always fail). Hand a caller its own
  `Date`s: copy what you hold (a `setTime` on a record you returned must not move your state), and copy what you are
  given too (the caller may move the instance after the call).
- A mailbox row (or document) whose times are not in the canonical spelling is unreadable, and a notice appended to it
  is refused with `StoreError.UnreadableRecord` rather than written over what you cannot read: the change of its pause is
  rolled back whole. The core's SQLite store takes that strict side (nothing is dropped silently); set such a row aside
  yourself before the change is tried again.
- `storeConformance`'s pause cases use times with milliseconds and other `Date` instances of the same instant: a store
  that truncates milliseconds, keeps a time in local time, returns the instance it holds (a record a transition returns, a
  claim's notices included) or compares by reference fails them, as does one that binds the keyset of the reminder or the
  unsent-reassigned scan as another spelling of the time, orders two pauses of one millisecond by anything but
  `(tenantId, pauseId)`, or writes an Invalid Date.

## Recipes: SQL

**The store's time decides a lease's expiry (#533)** — never the calling instance's clock, which
may run ahead or behind the others. Inject `StoreClock` (`@Injectable({ deps: [PostgresConnection,
StoreClock, ApplicationContext] })`): with `storeClock.source === StoreTimeSource.Database` (production) every statement that
takes, renews, yields, reclaims, fences or closes a lease reads the database's own time once,
inside that statement — PostgreSQL `clock_timestamp()` in a CTE, MongoDB `$$NOW`, Redis `TIME` in
the script; with a test's clock injected (`StoreTimeSource.Test`, `testWith` and the contract
suites' virtual-time cases) the statement takes `storeClock.now()` as a parameter instead, so the
suites can move time. Every take and renewal answers the time left, `remaining = expires_at − now`
of that one statement (`remainingOf(expiresAt, now)`, whole ms, rounded down) — `renew` returns it,
`undefined` once the lease is over; `acquire` and `reclaim` return it on the lease. The holder
trusts its lease for `remaining − 1 s` from the moment it **sent** the request, on its monotonic
clock, so neither the database's clock nor its own wall clock is ever compared with another's. A
renewal never shortens a live lease. Build the contract target from `context.storeClock`: the
suites' "store's time is the authority" cases run on real time with the other instance's own clock
(`context.clock`) off by ± lease/2, ± lease and ± 10 × lease, and a store that reads it fails them —
on every run (#762): each call's real start and end are measured, an attempt is judged only when
they prove the lease surely live and then surely over by the store's time and the other way round
by the skewed caller's, a stalled attempt runs again on a fresh tree (up to 10), and a case with no
timed attempt fails, never passes.

```sql
-- $now: clock_timestamp() in production, the test's clock (a parameter) when one is injected
WITH t AS (SELECT clock_timestamp() AS now)
UPDATE agboss_execution_leases SET expires_at = t.now + make_interval(secs => $5 / 1000.0)
  FROM t
  WHERE tenant_id = $1 AND root_execution_id = $2 AND holder_instance_id = $3 AND token = $4
    AND NOT released AND expires_at > t.now
  RETURNING floor(extract(epoch FROM expires_at - t.now) * 1000) AS remaining;  -- no row: over
```

**A lease, taken in one statement**: the conflict decides, so two instances can't both win.

```sql
INSERT INTO agboss_execution_leases AS l
  (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, finished)
VALUES ($1, $2, $3, 1, $4, false, false)
ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
  holder_instance_id = EXCLUDED.holder_instance_id,
  token = l.token + 1,
  expires_at = EXCLUDED.expires_at,
  released = false
WHERE NOT l.finished AND (l.released OR l.expires_at <= $5)   -- $5: the store's now (#533)
RETURNING token;                                       -- no row: refused
```

`renew`, `release`, `yield` and `retire` are one `UPDATE … WHERE tenant_id = $1 AND
root_execution_id = $2 AND holder_instance_id = $3 AND token = $4 AND NOT released` each, and
succeed only when exactly one row changed; `renew`, `yield` and `reclaim` add `AND expires_at > $5`
(the store's now, read in that statement, #533).

**The boundary (#534): a lease is live while `expires_at > now`, and only then — for every
instance, its holder included.** At `now >= expires_at` it is over: `acquire` takes it (`expires_at
<= now` above), and the holder's `renew` and `yield` are `false`, its `reclaim` `undefined`, its
`renewNow()` lost and every fenced write at its token refused, whether another instance took it
or not. One comparison everywhere — never `>=` in one statement and `>` in another, never holder
and epoch alone: at the very instant of expiry a takeover and a renewal would both be legal, and a
renewal that wins after `leaseStateOf` or a fence check gave the lease up keeps two owners. The
holder takes its tree again only by `acquire`, at the next epoch, a takeover from itself
(`takenOverFrom` names it). The suites pin it 1 ms before, exactly at and 1 ms after the expiry, for
each of these operations.

**A fenced effect, one transaction**: the lease row is locked first, so a takeover waits for the
commit, or the commit sees the takeover. The statements below leave out the tree's marks: after the lease,
lock and read the fence row of the key's root (cancel, stop, pause fence, erasure) in the same transaction, as
the contract table above says. Without it a cancelled tree can still charge.

```sql
BEGIN;
SELECT token, expires_at, released FROM agboss_execution_leases
  WHERE tenant_id = $1 AND root_execution_id = $2 FOR UPDATE;  -- held, at the token, not expired?
INSERT INTO agboss_fenced_effect_marks AS m (scope_key, highest_token, stored_at)
  VALUES ($3, $4, $5)
  ON CONFLICT (scope_key) DO UPDATE SET highest_token = GREATEST(m.highest_token, EXCLUDED.highest_token)
  RETURNING highest_token;                                     -- above the token: refused
SELECT result, fingerprint, origin FROM agboss_fenced_effect_results WHERE … FOR UPDATE;
-- found → replayedFromOf(key, row), the stored result; else the work's own statements, then:
INSERT INTO agboss_fenced_effect_results (…) VALUES (…);
COMMIT;                                                         -- any refusal or throw: ROLLBACK
```

The work takes the transaction (a `PoolClient`) from the connection's `requireTransaction()` and runs
its business statements in it. A business
key's row is the same for every scope of the tenant, so two leases can race on it: give it a
unique key and lock it (`FOR UPDATE`), never only the lease.

**An outbound call**:

- `saveIfAbsent` is `INSERT … ON CONFLICT DO NOTHING`;
- `markPending` is a compare-and-set:
  `UPDATE … SET status = 'pending', attempt = $a, attempt_owner = $o, timeout = COALESCE($t, timeout) … WHERE … AND status = $s AND attempt = $n AND attempt_owner = $p`,
  which wins only when one row changed; the claim's `timeout` and `ttl` take the place of the ones before when it
  names them (`ttl: null` is a value: kept for good), and so do its `request` (#1910) and its `cost` (#1843: the price
  of the new attempt, reserved while it is pending; `cost: null` is a value: the recorded price is removed) — a store
  that keeps the old `cost` lets a resend pass a budget it no longer fits;
- `markCompleted` and `markFailed` compare the attempt owner the same way;
- `leaseStateOf` is `SELECT … FOR UPDATE` on the lease row, then the conditional close, in one
  transaction.

All of them run after the same lease and mark check.

**A queued child**: `UPDATE … SET status = 'claimed', … WHERE id = (SELECT id … WHERE status =
'queued' ORDER BY depth DESC, queued_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING …`.

SQLite has no row locks. The core's stores run each atomic step in one `BEGIN IMMEDIATE`
transaction, which takes the write lock first. Its work must be synchronous. In a custom SQLite
repository every statement after an `await` must run through `connection.serve(…)`; outside it the
statement fails at once (#1317).

## Recipes: databases without SQL transactions

The rule is the same: the lease check, the mark, the key and the business write in one atomic step.
How a database gives that step decides **what it can hold**.

### MongoDB: multi-document transactions

agbossjs/mongodb is the reference ([MongoDB](MongoDB)); what it learnt:

- Transactions need a **replica set** (or a sharded cluster). Use `session.withTransaction(…)`
  with `writeConcern: { w: "majority" }` and `readConcern: "snapshot"`. It runs the whole callback
  again on `TransientTransactionError` (the work included: it must do nothing outside the session)
  and commits again on `UnknownTransactionCommitResult` (never runs it again).
- A read inside a transaction **does not lock**. Make the lease check a **write**: touch the lease
  document first, then read it in the same transaction. A concurrent take committed after the
  snapshot makes the touch conflict (`WriteConflict`: the transaction runs again and sees it); one
  not yet made waits for the transaction. The touch must **change** the document — `$set` of a
  value it already has is skipped by the server and locks nothing (a test's fixed clock writes the
  same `checkedAt` twice): count a field up as well. Set the time it writes from `$$NOW` and read it
  back: that is the store's now of the check. Touch and read the tree's fence document the same way,
  or a cancel cannot stop a write; the code below shows the lease alone.
- A business key's row is one for every scope of the tenant: lock it the same way (a write to a
  document of its identity) **before** the work runs, else two executions both run it and one
  aborts at its commit — the work ran twice.
- MongoDB's transactions take no lock they wait on: of two transactions on one document, the one
  that writes it second conflicts and retries. Of two calls one instance makes at once, the one
  that reached the server first wins, not the one called first — queue an instance's calls on one
  lease or key in the order they were made.
- `$expr` (and so `$$NOW`) is refused in an upsert's filter. Take a lease with a conditional update
  of the existing document, then an upsert matched only by "no lease yet": a held lease makes its
  insert a duplicate `_id`, refused.
- The result's `_id` is `effectKeyIdentityOf(key)` (a unique key). The scope's mark is an
  `updateOne(…, { $max: { highestToken: token } }, { upsert: true })` in the same transaction.
- The business documents are written with the same `session`. A business write outside it is
  outside the guarantee.
- Mind `transactionLifetimeLimitSeconds` (60 s by default): a long work aborts. Store a receipt,
  not a document.

```ts no-check: needs the mongodb driver — the shape of runOnce's transaction
await session.withTransaction(async () => {
  const id = { _id: JSON.stringify([tenantId, leaseExecutionId]) };
  // a write that always changes the document: the lease is locked for this transaction
  await leases.updateOne(id, [{ $set: { checkedAt: "$$NOW", checks: { $add: [{ $ifNull: ["$checks", 0] }, 1] } } }], { session });
  const lease = await leases.findOne(id, { session });
  if (!lease || lease.released || lease.token !== token || lease.expiresAt <= lease.checkedAt)
    throw fencedRefusalOf({ scopeKey, token, observedToken: lease?.token });
  // …the mark ($max), a business key's lock, the stored result by effectKeyIdentityOf(key), the work, the result
});
```

### Redis: one Lua script

- A script (`EVAL`, or a `FUNCTION`) runs **atomically**: nothing else runs on the server while it
  does. So the lease check, the mark, the key and the writes go in **one script**.
- The work can't call back into JavaScript mid-script. A Redis fenced effect's transaction is a
  **buffer of commands** the work fills, which the script runs after its checks.
- In a cluster, every key a script touches must be in **one hash slot**: put the tree in a hash tag,
  `{default:root-1}:lease`, `{default:root-1}:mark`. A business key's row (one per tenant and
  name) is in another slot than the lease. So a Redis store can't make a business-key effect and
  its lease check one script across a cluster.
- **The durability caveat.** Redis acknowledges a write before it is on disk (`appendfsync everysec`
  loses up to about a second on a crash), and replication is asynchronous. A failover can
  lose an acknowledged lease or result. Then two instances may each hold the lease: **two owners**
  after a failover, even with a correct script. `WAIT` narrows this window but does not close it.
  Run Redis with AOF `always` and a single primary for leases, or accept the window. For effects
  whose business rows live elsewhere, keep the fenced effects on that database and give the leases a
  lease row there, as a `ClusterExecutionLeaseRepository` does: fencing on Redis protects only writes
  that are in the same Redis.

```lua
-- KEYS[1] lease, KEYS[2] mark, KEYS[3] result (one hash tag); ARGV: token, now, result, …
local lease = redis.call('HMGET', KEYS[1], 'epoch', 'expiresAt', 'released')
if tonumber(lease[1]) ~= tonumber(ARGV[1]) or lease[3] == '1' or tonumber(lease[2]) <= tonumber(ARGV[2]) then
  return {'fenced', lease[1] or false}
end
local highest = tonumber(redis.call('GET', KEYS[2]) or '0')
if highest > tonumber(ARGV[1]) then return {'fenced', highest} end
redis.call('SET', KEYS[2], math.max(highest, tonumber(ARGV[1])))
local stored = redis.call('GET', KEYS[3])
if stored then return {'replayed', stored} end
-- …the buffered business commands, then:
redis.call('SET', KEYS[3], ARGV[3])
return {'ran'}
```

### DynamoDB: conditional writes and `TransactWriteItems`

- **A single item** is a compare-and-set by itself: `PutItem` / `UpdateItem` with a
  `ConditionExpression`. Taking a lease is one `UpdateItem` with `SET token = token + :one,
holder = :me, expiresAt = :until`, conditioned on `attribute_not_exists(pk) OR released = :true OR
expiresAt <= :now` (and not finished). A failed condition (`ConditionalCheckFailedException`)
  means refused.
- **A fenced effect** is one `TransactWriteItems`:
  - a `ConditionCheck` on the lease item (`token = :token AND released = :false AND expiresAt > :now`);
  - an `Update` of the mark with `highestToken <= :token`;
  - a `Put` of the result with `attribute_not_exists(pk)`;
  - the business items.

  Any failed condition cancels all of it (`TransactionCanceledException`, whose
  `CancellationReasons` say which condition). A cancelled result put means the key was stored:
  read it and replay.

- Limits: at most **100 items and 4 MB** per transaction, each item at most once. A transaction
  costs twice the capacity of a plain write. The business rows must be DynamoDB items to be inside
  the guarantee.
- An outbound call's compare-and-sets are single-item conditional updates. `leaseStateOf`'s close
  is an `UpdateItem` conditioned on the token and on the expiry, so a renewal that lands first makes
  its condition fail.

### Cassandra: lightweight transactions, one partition

- A lightweight transaction (`INSERT … IF NOT EXISTS`, `UPDATE … IF col = ?`) is a Paxos
  compare-and-set **within one partition**. A conditional `BATCH` must be in one partition too.
  There is no atomic step across partitions.
- Put the lease, the scope's mark and the step's results in the **partition of the tree**
  (`(tenant_id, root_execution_id)`). The fence check and the write are then one conditional batch:
  `UPDATE leases … IF token = ? AND released = false` plus `INSERT results … IF NOT EXISTS`.
- **What it can't hold:** a business key's row (one per tenant and name, from any tree) is in
  another partition than the lease. Its check and its write can't be one step, and neither can
  business rows of another table. A Cassandra store keeps fenced effects to rows of the tree's
  partition, or declares the opt-out with what it loses.
- Read with `SERIAL` / `LOCAL_SERIAL` where the next decision depends on the read. Never mix
  lightweight and plain writes on the same cells: a plain write ignores the Paxos state. Each
  lightweight transaction costs about four round trips.

## Every call is bounded (#928)

The framework bounds every call it makes to your store, whatever the store does: under a held
lease (a step's call, a pass's end, a child's run up to its completion) by the time the holder still
trusts the lease; any other call by 15 s; a retention delete (`delete…Before`) and every call of an
`FileRepository` by 5 minutes. A call that does not answer is of unknown outcome: it may have
taken effect. Under a lease the holder hands the tree over and does not release the lease; the next
holder replays the write's row, recovers the pending intent or resumes from the latest
checkpoint. Anywhere else the caller gets `StoreError.CallTimeout`. So:

- **Time out first.** Give your driver a command timeout below 15 s (the packages use 10 s; a lease's `renew` is bounded at 5 s, so answer it faster than that or the framework's bound ends it first) and throw
  `StoreError.CallTimeout` with `source: StoreOutcomeSource.Command`, the driver's error as the
  `cause`; for an error after the request was sent — a reset connection after a commit — throw
  `StoreError.OutcomeUnknown` with `source: StoreOutcomeSource.Transport` (#1017). Never turn either into "not done": retry nothing yourself, do not
  report a failure for a write you cannot tell.
- **Classify what you cannot tell, and only that.** Unknown: an error of a _write_ (or of a COMMIT)
  after the request was sent — a reset, a broken pipe, a timeout on the wire, the server going away
  mid-commit; when you are unsure, unknown: a wrong "unknown" costs one takeover, a wrong "known"
  undoes an order whose charge was taken. Known: a connect that never got
  through, a pool or queue wait, a statement refused by the database (a constraint, a
  serialization failure), an error before the COMMIT was sent (the session died, the transaction
  rolled back), and every read — a read has no effect. `fencedEffectContract` has a case for it: an
  ambiguous error thrown inside the effect must reach the caller as it is.
- **Say "nothing changed, try again" apart from "refused"** (#1609): `StoreError.Unavailable`, with the `store`, the
  `operation`, a `source` and the driver's error as the `cause`. It is for a read whose connection was lost, a connect that
  never got through, a pool wait that ran out, a session that died before the COMMIT was sent (`source` `Transport`, or
  `Command` for your own timeout), and for what the server itself takes back or does not take now: a deadlock or a
  serialization failure (40P01, 40001, 1213) and a server that is read-only during a failover (`source` `Store`). Never use
  it for a write that may have been applied. What the database refused for good (a constraint, a syntax error) keeps its
  own error.
- **What the name is for.** Under a lease such a call hands the tree over, as one of unknown outcome does: the lease expires
  and the next holder goes on from the last checkpoint. A root that `app.enqueue` accepted is tried again when it happens
  before its first step. With any other error the run ends `failed`, and its steps are undone: a store that throws its
  driver's plain `ECONNRESET` fails its runs at a short outage. Without a lease the caller gets the error as it is, and
  `isStoreOutcomeUnknown` is `false` for it. One that the application's own code throws inside `Idempotency.runOnce` is that
  code's error, not the store's.
- **What a long outage costs.** While the whole store is gone, a tree is handed over once: a takeover reads the running
  records and writes the lease, both in your store, so nobody takes the tree before the store answers again. While the
  store fails only in part (the lease can be taken, a later write of the run cannot be made), each next holder gives the
  tree up too, about once per lease (30 s), until that write passes. What these takeovers count towards
  `recovery.maxTakeovers` (#1878, [Recovery](Several-instances#recovery)) depends on the names of your errors: one is not counted when the instance
  that takes the tree over saw a call that was not for this tree fail lately, with `StoreError.CallTimeout`, `StoreError.OutcomeUnknown` or
  `StoreError.Unavailable` with `source` `Transport` or `Command`, or a call that takes, renews, yields or gives back a lease with any error but its
  refusals. A timeout of a fenced effect counts when the effect's own work took half of the `timeout` you name in the error or more, unless the error has a `cause` or the work threw it: give a timeout of the
  whole call no `cause`, and one of a single statement the driver's error. An outage that
  fails only the tree's own calls counts, and holds the tree at the third takeover; any outage does at ten times the limit.
- `storeConformance` does not check the name, since it has no way to cut your store's connection: test it with a
  connection that you cut.
- **A late commit must be fenced.** The abandoned call may still commit after the next holder took
  over: it lands under the old token, which the store refuses (A2) — or before the takeover, which
  then waits for it.
- A value you give a test as an `overrides` entry is not bounded; a store class you list is.

## The checkpoint saver contract comes from `@agboss/core/stores` (#1553)

A store's checkpoint saver extends LangGraph's `BaseCheckpointSaver` — the same class the runtime
compiles its graphs with. Import it, and every type its methods name, from `@agboss/core/stores`:
`BaseCheckpointSaver`, `copyCheckpoint`, `emptyCheckpoint`, `Checkpoint`, `CheckpointTuple`,
`CheckpointMetadata`, `CheckpointListOptions`, `ChannelVersions`, `PendingWrite` and `RunnableConfig`.
`@agboss/core` depends on `@langchain/langgraph-checkpoint` directly and keeps every LangChain import
behind one adapter, so a store package names no `@langchain/*` package of its own and gets exactly the
classes of the LangChain versions `@agboss/core` was installed with (its supported floor and ceiling:
`langchain-matrix.json`). A second copy of the checkpoint package in a project — a store that pins its
own — would be a second `BaseCheckpointSaver`.

```ts
import {
  BaseCheckpointSaver,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
  type RunnableConfig,
} from "@agboss/core/stores";

// the methods LangGraph calls, with the types the core re-exports
export abstract class MyCheckpointSaver extends BaseCheckpointSaver {
  abstract override getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined>;
  abstract override list(
    config: RunnableConfig,
    options?: CheckpointListOptions,
  ): AsyncGenerator<CheckpointTuple>;
  abstract override put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ): Promise<RunnableConfig>;
  abstract override putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
  ): Promise<void>;
  abstract override deleteThread(threadId: string): Promise<void>;
}
```

The same entry carries three more names a saver or a payload write needs (#1599): `WRITES_IDX_MAP`, LangGraph's own map of the
special write channels (`__error__`, `__scheduled__`, `__interrupt__`, `__resume__`) to their negative write indexes, which a
`putWrites` stores them at so they never collide with a regular write; the `LatestByStepCheckpointSaver` type, the saver that
also answers `latestByStep` (below); and `erasedWriteOf(tree, writer)` with its `WrittenTree`, the `ExecutionError.Erased` a write
throws when its tree was erased, so a late writer's value is never kept.

## The checkpoint saver's optional `latestByStep` (#962)

A checkpoint saver is LangGraph's `BaseCheckpointSaver`; its `getTuple` without a `checkpoint_id`
answers the greatest `checkpoint_id`. LangGraph's ids follow the host's clock, so after the clock
stepped back the greatest id is not the newest checkpoint. The framework notices a checkpoint id that
sorts out of order and _marks_ the thread (#682); a marked thread's continuation reads its latest
checkpoint by `(step, id)` instead. Without help the framework
does it by listing the thread's whole namespace and sorting it in memory, on every read for the
thread's life. A saver can answer it with one indexed read, by an **optional** method:

```ts
import {
  stepOf,
  type BaseCheckpointSaver,
  type CheckpointTuple,
  type RunnableConfig,
} from "@agboss/core/stores";

// the optional method a saver adds to LangGraph's own ones
declare const saver: BaseCheckpointSaver & {
  latestByStep?(config: RunnableConfig): Promise<CheckpointTuple | undefined>;
};
declare const config: RunnableConfig;
const newest: Promise<CheckpointTuple | undefined> | undefined = saver.latestByStep?.(config);
const order = stepOf({ step: 4 }); // 4; a missing or non-number step is -2 (NO_STEP)
```

- **The contract.** `latestByStep(config)` returns the checkpoint of `config`'s `thread_id` and
  `checkpoint_ns` (`""` when unset) with the **greatest `metadata.step`**; equal steps go to the
  **greatest `checkpoint_id`, compared by code point** (#1115: UTF-8 byte order, not by locale and not
  by UTF-16 code unit; PostgreSQL `COLLATE "C"`, not the database's default; MongoDB's own string
  order; so `"\u{10000}"` beats `"\uFFFF"`, which a JavaScript `<` would answer the other way). A `checkpoint_id` in `config` is ignored. A checkpoint whose step is missing,
  or not a finite number, counts as **-2** (`NO_STEP`; `stepOf(metadata)` is the core's one rule —
  use it where you compute the step). The tuple is read as `getTuple` reads it (pending writes,
  parent config); a thread or namespace without a checkpoint answers `undefined`.
- **Never stale, never half-written.** The step must be written in the same write as the checkpoint
  (a column or a field set by the same `INSERT` / document), or computed from the stored metadata by
  the index itself (a generated column, an expression index). The contract's concurrent case reads
  while another instance writes: every answer is a whole stored checkpoint and never goes back.
- **It is optional, and the scan stays.** A saver without the method keeps the old scan: the same
  answer, slower, correct. Add it for the speed (10 000 checkpoints: SQLite 120 ms → 0.03 ms,
  PostgreSQL 38 ms → 1.7 ms, MongoDB 3.7 s → 1.4 ms), not to be allowed to run.
- **Declare it.** `checkpointSaver: { instance: …, capabilities: [StoreCapability.LatestByStep] }` in
  the store's `storeConformance` entry runs the five cases of `checkpointSaverContract`: the newest
  by step with ties by id, the -2 rule and namespaces, a checkpoint put again and `deleteThread`, random histories
  (a clock step-back included) equal to the scan from either instance, and concurrent writes. A saver
  that has the method and does not declare it fails `[store-conformance.capability-not-declared]`;
  one that declares it without the method, `[store-conformance.capability-missing]`.
- **The cases are valid LangGraph checkpoints** (#1037). Each puts its marker as a channel with a
  version (`channel_versions` and `newVersions`), so a saver that keeps a channel's value as a blob
  of a version listed in `newVersions` (LangGraph's `PostgresSaver`) returns it too. Your `put`
  needs nothing the cases do not give it.
- **How the stores do it.** SQLite: a `VIRTUAL` generated `step` column on the metadata's JSON and
  an index on `(thread_id, checkpoint_ns, step DESC, checkpoint_id DESC)`; an older version's
  positional `INSERT` still works on the file (#1035). PostgreSQL: an expression index on
  `metadata->'step'` (`::numeric`, so a huge or fractional step cannot fail an `INSERT`), built
  `CONCURRENTLY`. MongoDB: a `step` field in the checkpoint's document, the index `latest_by_step`,
  and old documents given their `step` when their thread is first read.

## Prove it: `storeConformance`

One call runs every contract the store set claims, with the same cases the core's own stores run
(their suites are named `<contract> (<name>)`), and the `store set (<name>)` cases. Those check that
each fencing store's class declares its backend (`static store`), the same as the set's lease store
(`stores.executionLease`) — unless it opts out —, and that the lease store its own contract ran on
is of that backend too (#542), so the set will assemble beside its own leases and its races were
proven on them.

<!-- snippet-context
declare class PoolClient { query(sql: string): Promise<void>; }
import {
  ExecutionAuditLogRepository,
  ExecutionLeaseRepository,
  OutboundCallRepository,
  RateLimitRepository,
  type ApplicationContext,
  type Clock,
  type StoreClock,
} from "@agboss/core";
import type { FencedEffectTarget } from "@agboss/core/testing/contracts";
declare class Pool { query(sql: string): Promise<void>; }
declare const pool: Pool;
declare const PgLeases: new (pool: Pool, clock: StoreClock, application: ApplicationContext) => ExecutionLeaseRepository;
declare const PgLeaseLog: new (pool: Pool) => ExecutionAuditLogRepository;
declare const PgCalls: new (pool: Pool, clock: StoreClock) => OutboundCallRepository;
declare const PgRateLimits: new (pool: Pool, clock: Clock, application: ApplicationContext) => RateLimitRepository;
declare function pgFencedEffects(pool: Pool, clock: StoreClock, application: ApplicationContext): FencedEffectTarget;
-->

```ts
// tests/store-conformance.test.ts — in the store's own repository, run by vitest
import { storeConformance } from "@agboss/core/testing/contracts";

storeConformance({
  name: "PostgreSQL",
  reset: () => pool.query("TRUNCATE agboss_execution_leases, agboss_fenced_effect_results"),
  stores: {
    executionLease: (context) => new PgLeases(pool, context.storeClock, context.application),
    executionAuditLog: () => new PgLeaseLog(pool),
    fencedEffect: (context) => pgFencedEffects(pool, context.storeClock, context.application),
    outboundCall: (context) => ({
      calls: new PgCalls(pool, context.storeClock),
      leases: new PgLeases(pool, context.storeClock, context.application),
    }),
    rateLimit: (context) => new PgRateLimits(pool, context.clock, context.application),
  },
});
```

- **Each store** of the `StoreSet` is a `StoreEntry`: a factory `(context) => store` of a
  `StoreInstanceContext` (its clocks, its instance id, its application context), or `{ instance,
reset?, close?, capabilities? }` when it needs a reset, a close or a capability of its own. The set's `reset` runs before each case of a store without its own.
  Every case builds two instances on one backing store, on the case's `VirtualClock`.
- **A set with a lease store must claim the other fencing contracts**: the fenced effect, the
  outbound call and the audit log. Otherwise it lists them in `without`. A set of coordination
  stores (leases, rate limits, the queue on Redis) says `without: ["fencedEffect",
"outboundCall"]`, and an application on those leases then lists no such store either. A set that
  forgets one fails its test file before any case runs, with `StoreConformanceError`:
  - `[store-conformance.missing-fencing-contract]` names the missing contract and what its cases
    prove;
  - `[store-conformance.lease-store-required]` is a fencing store without its lease store;
  - `[store-conformance.without-implemented]` is a contract both given and left out;
  - `[store-conformance.invalid-without]` is a `without` entry that may not be left out;
  - `[store-conformance.unknown-store]` is a key of `stores` that names no contract (a typo such as
    `rateLimits`): its store would never be tested (#542);
  - `[store-conformance.empty]` is a set with no store;
  - `[store-conformance.invalid-interleavings]` is an explorer budget that is no budget (#799): a
    `depth`, `walks` or `walkDepth` that is not a whole number of at least 1 (`walks: 0` would
    search nothing and pass), a `seed` that is not whole, a `timeLimit` that is not positive, a key
    the explorer has no option for.
- **What the set does not check is shown, never passed** (#799). `store set (<name>)` lists every
  contract the set does not claim as a skipped case, `does not claim stores.<key>`, with the reason
  (left out in `without`, or not given).
- **A store declares its optional capabilities** (#831). The child queue's `watchQueued` (#777) and
  the checkpoint saver's `latestByStep` (#962, above) are two, the pause store's `watchAnswered`
  (#1614, [below](#an-answer-that-wakes-the-workers-1614)) a third. For the child queue: `childExecutionQueue: { instance: (context) => new PgChildQueue(pool, context.clock),
capabilities: [StoreCapability.WatchQueued] }` (`StoreCapability`, `@agboss/core/testing/contracts`).
  A declared capability's cases must pass on both instances' stores (else
  `[store-conformance.capability-missing]`); one not declared is skipped, with the reason, on a store
  without it — and fails on a store that has it (`[store-conformance.capability-not-declared]`):
  the suite reads what the store claims, not its shape. A capability that is no `StoreCapability`,
  or not one of that contract's, fails the file (`[store-conformance.invalid-capabilities]`).
- **The fair claim has contracts of its own** (#1616), which `storeConformance` does not run: see
  [A queue that claims fairly](#a-queue-that-claims-fairly-1616).
- **The races the suites run**, each round after round, in both orders:
  - a zombie's write racing its lease's release, the next take and the new holder's write of the
    same key: one business row;
  - two instances on one key, and on one business key from two executions;
  - two attempts of one intent;
  - `leaseStateOf` against a late renewal and against a take;
  - two instances' `acquire` of one free lease — never leased, released, expired (#695): exactly
    one is given it;
  - the lease released and taken **while** its holder's fenced write runs, the new holder writing
    nothing (#695): the take waits for the write, or the write is refused. The zombie's race above
    writes the same key on both sides, so a unique result row hides a lease check that takes no
    lock; this one does not. A store whose work must be synchronous (SQLite) passes it trivially;
  - the lease **running out** while its holder's fenced write is open, and the other instance taking
    the expired lease (#959): the same rule by expiry instead of release. It runs on real time with
    the store's own clock (a 300 ms lease, the write waits past it). A store whose open write holds
    off a release but not the take of an expired lease (a lock keyed on the released state) passes
    the case above and fails this one.

  The core proves they bite: deliberately broken sets fail them, each on the rule it breaks
  (`tests/testing/contracts/broken-store-set.test.ts`, `contract-gaps.test.ts`): check-then-write,
  business rows outside the transaction, a read-then-close `leaseStateOf`, a audit log on a pre-#508
  row schema, stores of no backend or another, a check-then-write `acquire`, and a fenced effect
  whose lease check is a read that locks nothing.

- One function per contract (`fencedEffectContract`, …) is still there for a store run on its own. Among them:
  `threadPruningContract` (`pruneThreadTurns` of a record store), `executionRecordLeaseContract` (a record store on the
  lease store's database), `treeDataProbeContract` (takes the erasure target), `experimentContract`,
  `reflectionRollupContract` and `sealedCheckpointSaverContract` (a checkpoint saver keeps sealed values sealed).

### A queue that claims fairly (#1616)

`claimNextQueued` and `claimFirstByStatusQueuedOrderByDepthDesc` take a parameter `fairness` (`QueueClaimFairness`): the
strategy, `maxConcurrentPerTenant` and the tenants this instance excludes. A queue that ignores it keeps the order of 0.1.3 and no cap,
and passes every contract of `storeConformance`. One that honours it says so with `static readonly claimsFairly = true`, and runs:

- `rootQueueFairnessContract(target)` and `childQueueFairnessContract(target)`: the order, the cap and its places, claims at once;
- `tenantCapContract(target)`: the cap both queues share, and that a level's turns are its own; a target gives `{ rootQueue, childQueue, leases? }` over one backing store. Without `leases` the cases of
  an expired lease and of a held tree are skipped, with the reason;
- `tenantQueueStateErasureContract(erasureTarget, { collection?, claimedTotal? })`: the names are those `rawRows` gives.

#### Split-backend queues (#786, #1616)

When the root queue and child queue may be on different backends (`static store = { backend }`; fail-closed when either omits it — for example PostgreSQL roots/records and Redis children), stores implement these optional methods and pass `splitQueuesContract` from `@agboss/core/testing/contracts`:

- **Child queue (`ChildExecutionQueueRepository`)**:
  - `listDemandByRoot(query, page)`: `query: Pick<DemandQuery, "buildId" | "primaryBuildId">`, `page: { limit, after?, maxRunningIds? }`. Return only roots with `queued > 0` or non-empty `runningExecutionIds`, omitting queued children wake-refused for `query`, in stable cursor order by `(tenantId, rootExecutionId)` backed by an index (no `KEYS`/`SCAN`), omitting `nextCursor` on the final page. A queue that sees leases omits running children known to be live (non-mirrored); one that does not returns all running children's IDs. Cap total `runningExecutionIds` per page at `maxRunningIds` and set `isTruncated: true` when hit.
  - `activeCountsByTenant(options?)`: return a `ReadonlyMap<string, number>` with non-zero counts of currently-at-work, non-waiting rows in this queue only (no `KEYS`/`SCAN`). When `options.areLeasesElsewhere` is `true`, running rows with no local lease row count until they end.
  - `listActiveTenants(page)`: return distinct tenants with a `Queued` or `Running` row in this queue, sorted by `tenantId` backed by an index (no `KEYS`/`SCAN`), omitting `nextCursor` on the final page.
  - Honor `QueueClaimFairness.externalActiveByTenant` inside atomic claims, `findQueuedIsolatedWorkerChildren`, `claimIsolatedWorkerByTenantIdAndExecutionId`, `hasClaimable`, `hasQueuedUnderCap`, and `TenantLeastInFlight`.
- **Root queue (`RootExecutionQueueRepository`)**:
  - `activeCountsByTenant(options?)` and `listActiveTenants(page)` with the same contracts as above (for the root queue only).
  - Honor `QueueClaimFairness.externalActiveByTenant` inside `claimNextQueued`, `hasQueuedUnderCap`, and `TenantLeastInFlight`.
- **Records store (`ExecutionRecordRepository`)**:
  - `filterChildDemandRoots(trees, query)`: `query: DemandQuery`. Evaluate DB-owned eligibility in a batch — `acceptsQueuedChildren` is `true` iff not erased, not frozen (unless cancel/stop requested), and matches `query.workflows` when given (root wake refusals never hide queued children); `isRunning` is `acceptsQueuedChildren`, record status is `running`, and not wake-refused for `query` (including build-scoped marks; the root's lease plays no part).
- **Lease store (`ExecutionLeaseRepository`)**:
  - `filterLiveLeases(trees)`: return the set of `${tenantId}\u0000${rootExecutionId}` keys with live non-mirrored leases (`ClusterExecutionLeaseRepository` delegates to its coordinator). Used by the core in batches of `childDemandPageSize` for `runningExecutionIds` of `isRunning` roots.
  - `filterRetiredLeases(trees)`: return the set of `${tenantId}\u0000${rootExecutionId}` keys whose lease is retired (`released = 3`) in one batched read (`ClusterExecutionLeaseRepository` delegates to its database). Called once per batch only for children not returned by `filterLiveLeases` so retired children never count as dead work even when the child queue cannot see leases.
- **Fail-closed & privacy rules**:
  - Missing `filterChildDemandRoots` or `filterLiveLeases` rejects wake demand with `StoreError.DeploymentUnsupported`; missing `activeCountsByTenant` on either split queue rejects startup with `StoreError.DeploymentUnsupported` when `maxConcurrentPerTenant` or `TenantLeastInFlight` is enabled.
  - `maxConcurrentPerTenant` is a throttle: simultaneous claims on two backends may pass the cap momentarily and self-correct on the next claim; hard cost limits belong to `@Budget`.
  - Never emit tenant IDs in any metric label or warning log (`metrics.wake-demand-truncated`, `metrics.active-tenants-truncated`).
  - Single-backend deployments (`rootQueue` and `childQueue` declaring the same `static store.backend`) never call any of the split-backend methods (unless `countDemand` is absent and `listDemandByRoot` is present).

**Levels.** The root queue is one level, `("root", 1)`, and each depth of the child queue is one, `("child", depth)`. A claim serves one level, and
only that level's virtual times move. One `V` for all of them is wrong: the claims of one level lift it past a tenant another level just charged,
which is then level again and older, and that level is first come, first served.

**What it keeps**, whole numbers of 64 bits:

- `tenant_queue_state (tenant_id, queue, depth, virtual_time, claimed_total, updated_at)`, one row per tenant and level it claimed at;
- `queue_system_time (queue, depth, virtual_time, updated_at)`, one row per level: its virtual time `V`, in a table of its own so that no tenant id
  can name it;
- on each queue row `is_waiting` and `fair_charge`, both cleared by a claim (`fair_charge` is then set), a requeue, a park and an end, and
  `waiting_token`, which nothing clears.

Both tables are in both data maps. A tenant's erasure deletes its rows of the first and keeps the second.

**The claim, in one transaction:**

1. A tenant may be served when it is not excluded and has fewer rows **at work** than the cap, its roots and children of every depth counted
   together. A row is at work when it is not `is_waiting`, its tree has no framework hold (`agboss_tree_fences.hold_reason IS NULL`), and its lease
   lives (`execution_leases.released = 0 AND expires_at > now`): a `running` row, or a `paused` one with an `ended_at` that an answer resumed (a parked root has
   none and never counts). A `running` row also
   counts for 30 s after `claimed_at`, before its worker took the lease; after that a row without a lease row is a dead worker's. With
   `fairness.areLeasesElsewhere` no lease row will ever say so: a `running` row without one then counts until it ends. The
   core sets it unless both queues and the lease store declare one backend (`static store = { backend: "postgres" }`); leases on a cluster
   are compared by the database they are mirrored into.
2. The level is the deepest one with an eligible row of a tenant that may be served. Read its `V`, 0 before its first claim.
3. Of its rows the order is `GREATEST(virtual_time, V)`, then `queued_at`, `execution_id`, with the tenant's virtual time at that level;
   `TenantLeastInFlight` puts the number of rows at work first, `Fifo` leaves the virtual time out.
4. The claim starts at `start = GREATEST(virtual_time, V)`: `virtual_time = start + charge`, `claimed_total + 1`, `fair_charge = charge`. The
   charge is 1 000 000, for `TenantWeighted` `ROUND(1000000.0 / weight)`; `Fifo` charges nothing and writes no row.
5. `V = GREATEST(start, V + GREATEST(1, ROUND(1000000.0 / W)))`. `W` is the sum over the tenants with a row queued at this level, the claimed one
   still among them: each adds 1, for `TenantWeighted` the weight of its first queued row there. Tenants the claim passes over count too: at
   their cap, excluded, or with rows of another build. Write `1000000.0`: between whole numbers PostgreSQL's `/` cuts the fraction off before
   `ROUND` sees it.
6. `requeueIfClaimed`, and `saveIfAbsent` of a claimed child, take the row's `fair_charge` off the tenant's `virtual_time` at the row's level
   again; `V` stays.

`W` may be counted at each claim or kept as a sum in the transactions that queue and claim. With 128 waiting tenants or more at a level it may also
be kept for some claims, at most one in 64 of the number of tenants, as the core's SQLite queues do; below that the contracts expect it exact.
The price: when many tenants leave at once `V` moves too slowly until the next count, and a tenant can wait longer than the bound below by the
tenants last counted divided by 64, once: 157 claims after 10 000 left together.

`deleteExpiredBefore` of the root queue also deletes, uncounted, every level with `updated_at < cutoff` and nothing queued at it, with all its tenant
rows, and of the other levels the tenant rows with `updated_at < cutoff` and `virtual_time <= V` of the level. A child queue in another database than
the roots may delete an empty level by itself. No claim orders by an ended level, so nothing else has to remove it.

**Shadow executions (#1665).** A root with `is_shadow_dry_run` is mirrored work, outside all of the above. The claim looks at the live
roots first, by the rules above and with every read of them limited to live rows: the front row, the rows at work, the waiting tenants of
`W`, `hasQueuedUnderCap`, `countActiveTenants`. Only when that finds none does the same transaction take the shadow with the lowest
`queued_at, execution_id` that passes the `eligibility` and `codecs`; it reads no cap and no `excludeTenantIds`, writes no `virtual_time`
and no `V` of any level, and leaves `fair_charge` null. A store that ignores `fairness` has the same order: live first. `countByStatus` counts live roots
alone and answers `queuedShadows` beside them. Children need no such column: a dry run queues none.

**Which clock.** The order reads none. For the count, compare `expires_at` with the time that wrote it, as your lease store does (`StoreClock`: the
database's own time in production, the test's in a contract run), and `claimed_at + 30 s` with the time your claim writes there. Read the time after
the lock is held: PostgreSQL's `now()` is the start of the transaction, so a claim that waited would count leases that ran out meanwhile; use
`clock_timestamp()`, in MySQL `SYSDATE(3)`, not `NOW(3)`.

**A bound of the numbers.** `V` grows by at most 1 000 000 a claim. One tenant alone at a level that is claimed from 1 000 times a second brings it to
2^53, above which a double is not exact, in 104 days; `n` equal tenants that always wait, in `n` times as long. So do one of two:

- calculate in the database, in its 64-bit integers, and never read a virtual time into the client: 292 years at that rate;
- or do as the core's queues do, and as a Redis script must, whose numbers are doubles: a claim that finds `V` at 2^52 or above first sets every
  `virtual_time` of the level to `GREATEST(virtual_time - V, 0)`, in its own transaction, and goes on with `V = 0`. The order stays as it was.

No contract case can claim that often: test it with the two tables written by hand.

**What it guarantees.** For the claims of one level, whatever is claimed at the others, among tenants with room under their cap: while a tenant of weight `w` waits,
the sum of `w / W` over the claims stays within `N + 1` and two claims' shares. `N` is the number of tenants whose rows were already older when it
began to wait. Nothing that arrives later is in `N`, so no stream of new tenants starves it. That holds for `TenantRoundRobin` and `TenantWeighted`;
`TenantLeastInFlight` puts a tenant with a run at work after every newcomer with none, for as long as they come. When its own row is the oldest it is served within
`W / w + 2` claims. It does wait for those who came before: a tenant of weight 1000 behind 200 older tenants of one row each is served 201st.

**PostgreSQL and MySQL: take a lock before counting.** `SELECT … FOR UPDATE SKIP LOCKED` locks the row a claim takes and nothing
else: two claims at once each count the tenant's rows before the other's commit, both find room for one more, and both take it. The same
two read one `virtual_time` and the second write loses the first charge. The cap counts both queues and all depths, so the lock is one for all of
them, whatever level a claim serves: one short lock is the simple way, and no slower than a lock per tenant, whose holders wait for each other at the
row of `V`:

1. lock the one row of a table of its own, `queue_claim_lock (id)`, inserted with the schema: `SELECT id FROM queue_claim_lock FOR UPDATE`;
2. **with the lock held**, read the time, the virtual times and the counts: in PostgreSQL a new statement under `READ COMMITTED` sees what the lock
   waited for; under `REPEATABLE READ`, MySQL's default, it does not: use `READ COMMITTED`, or locking reads;
3. take the tenant's first eligible row (`FOR UPDATE SKIP LOCKED` is right here), charge the tenant, move `V` and commit.

**The order of the locks.** The tree's fence row, the claim lock, the queue row, the tenant's state, the level's `V`. Whatever writes two of these
takes them in this order, or two transactions can wait for each other:

- **never wait for a fence row with the claim lock held**: another transaction may keep that row as long as it runs, and every claim would stand
  still. Only what queues a claimed child again (`saveIfAbsent` with `claimedAt`) may need both, where your store checks the fence in it: the fence first;
- a **claim** locks no fence and no lease, it only reads them: with a join, lock the queue row alone (`FOR UPDATE OF q SKIP LOCKED`), since a plain
  `FOR UPDATE` locks the rows of every joined table;
- a **give-back** (`requeueIfClaimed`, a child queued again, and `parkByTenantIdAndExecutionId` with `claimedAt`) takes the claim lock before the queue row. The claim writes `virtual_time` as an absolute value and would overwrite one made at
  the same time;
- an **erasure** takes the claim lock before the queue rows too, or else deletes the queue rows before the tenant's state, never after;
- the **retention** takes the lock before it deletes states and levels: a claim must not charge a level that is being removed. The rows of erased
  trees it removes in transactions of their own, without the lock: in MySQL a `DELETE` that joins the fences may lock them;
- an end, a pause and `markWaitingForChildren` write one queue row and need no lock: they only free a place, or take one back that is never refused.

A counter of running rows per tenant is no substitute for the count: every way a row leaves `running` would have to keep it, a worker's death
included, and the contracts have a case for each.

With a lock per tenant instead:

- pick the tenant without a lock, lock it, read again and pick again. If another tenant is first now, roll back and start over; never hold the
  locks of two tenants. All idle claimers pick the same first tenant, so set a bound, 5 restarts, and answer "nothing claimed" after it;
- lock the tenant by an advisory lock, for its rows are one per level: `pg_advisory_xact_lock(hashtextextended(tenant_id, 0))`; for MySQL's
  `GET_LOCK` a hash, since a name has at most 64 characters and a tenant id up to 200: `CONCAT('agboss:', LEFT(SHA2(tenant_id, 256), 48))`,
  released after the commit;
- write `V` last, by `GREATEST(virtual_time, …)`; the retention locks the tenants whose rows it deletes, in the order of `tenant_id`, one per
  transaction.

**MongoDB.** The lock is a document of its own, `{ _id: "queue" }` in `queue_claim_lock`. Create it when the store starts, and take a duplicate key
there for success: two first claims that both `upsert` it inside their transactions can fail with one.

- A claim, a give-back, a tenant's erasure and the retention are each one transaction whose **first write** is `updateOne({ _id: "queue" }, { $inc: {
  revision: 1 } })`: of two at once the second gets a write conflict and starts over, with a snapshot that has the first one's claim. A read of the
  document alone conflicts with nothing. A save of a claimed child that checks its tree's fence writes the fence before it.
- The transaction has `readConcern: "snapshot"`, `writeConcern: { w: "majority" }` and `readPreference: "primary"`: with less a claim can count on a
  claim that is rolled back.
- `withTransaction` starts over for up to 120 s, and with many idle claimers most of them do. Run the claim yourself instead: at most 5 tries on
  `TransientTransactionError`, with a random wait of up to 50 ms, then answer "nothing claimed"; the next wake-up or sweep looks again. A give-back
  and an erasure must not be given up: they use `withTransaction`. Repeat a commit of unknown outcome (`UnknownTransactionCommitResult`), never the
  claim.
- The rows at work are three reads in that transaction: the `running` rows of both queues that do not wait, joined by `$lookup` on
  `(tenant_id, execution id)` with `execution_leases` and on `(tenant_id, root id)` with `agboss_tree_fences` for a hold; and from the live leases
  the `paused` rows they belong to. Compare with `$$NOW`.
- The waiting tenants are an aggregation over the queued rows of the deepest claimable level: sort by `(tenant_id, queued_at, execution_id)`, `$group`
  by tenant with `$first`, then join the states of that level.

**Redis.** One Lua script per claim; a script is atomic, so there is no lock. All keys share one hash tag, or a cluster refuses the script. Keep:

- per level a hash of the waiting tenants to the weight of their first row, and the sum of these weights; round-robin's `W` is the length of the hash.
  Whatever changes a tenant's first row (enqueue, claim, requeue, withdraw, erasure) reads the next first row and writes its weight;
- per level and tenant a sorted set of the waiting rows by `queued_at`: members of one score are in the order of their bytes, which is `execution_id`;
- a sorted set of the child queue's levels with a waiting row, by depth;
- per level `V`, and a hash of the tenants' virtual times. Both go when the level's last row leaves the queue and nothing of it runs;
- per tenant a set of its `running` rows, and one of its `paused` rows whose lease was taken again: the script of `acquire` adds a row that is
  `paused` to it, `release`, `retire` and the end of the run take it out;
- on the row itself `is_waiting`, `waiting_token`, `fair_charge`, `claimed_at`, its root's id, and the build and codec fields the claim filters by;
- a key per held tree, written by `raiseFrameworkHold` and deleted by `clearFrameworkHold`, after the database that keeps the hold: a script reads
  nothing else.

The script (1) counts, for each waiting tenant it may still serve, the members of its two sets that are at work by step 1 above: not waiting, not held,
the lease key alive or the claim younger than 30 s; with `areLeasesElsewhere` a `running` row without a lease key counts; (2) goes from the
deepest level up; (3) at a level reads `V` and takes the least `(start, queued_at, execution_id)` over the tenants with room, of each the first row
that passes the build, codec, placement and `excludeInstanceId` filters, which come as arguments; (4) moves the row to the running set and writes
the tenant's virtual time, `V`, the tenant's next weight and the sum. Read the time once, by `TIME`. Lua's `tostring` and `..` keep 14 digits, and a
virtual time passes that after 100 million claims: write numbers by `string.format("%.0f", n)`. Enqueue, requeue, withdraw, mark, end and
erasure are scripts that keep the same keys.

**Leases on another store.** When the leases live on a cluster (Redis) and the queue in a database, the mirrored lease row never runs out by
itself (`CLUSTER_LEASE_EXPIRY`): a dead worker's place is free when another instance takes the tree over, not at the lease's end.

**The children of a process of their own** (`placement` `IsolatedWorker`). `claimIsolatedWorkerByTenantIdAndExecutionId` takes `fairness` too: it
claims nothing when the tenant is excluded or at its cap, else it charges the tenant (4.), in one transaction and under the same lock, and moves `V` (5.).
`findQueuedIsolatedWorkerChildren` takes it to name only the children that may run now: of each tenant as many as it has places, by depth,
then in the order claims one after another would take them. It charges no one.

**`hasClaimable(eligibility?, fairness?)`** of the child queue, required of every store (#1609): whether the general claim with the same arguments would
take a row for this instance now. One and the same row has to pass all of it: `queued`, not `IsolatedWorker`, its `excludeInstanceId` not this
instance, the build's gate, the tenant not excluded and under its cap. It is a read: it charges no one and moves no `V`. The roots of an instance
wait while it answers `true`, so a `true` for a child the instance may not claim stops them.

**`refused`**, the last parameter of `claimNextQueued`, required of every store (#1609): the roots this instance found it cannot run, each by its
`tenantId` and `executionId`. In the same atomic claim, live and shadow, fair or not, skip each of them and every later `queued` root of its
thread (by `queuedAt`, then `executionId`), as for a codec in `codecs`. Skip only while the named root is itself `queued`, charge no tenant for a
skipped row, and write nothing: another instance's claim, which does not name the root, takes it. An empty list is no filter. The list has no fixed
length, so pass it as one value (a JSON or array parameter), not as one placeholder a root. It holds for one claim: the worker names a root for a
pause and then leaves it out, to try it again, so the skipping promises no order within a thread. The worker puts a refused row back at once and looks
again, so a claim that ignores `refused` returns the same root for ever and nothing behind it runs. `rootExecutionQueueContract` and
`rootQueueFairnessContract` have the cases.

**Two more methods**, optional on the contract and needed with `claimsFairly`: `markWaitingForChildren(tenantId, executionId, isWaiting, leaseToken)`,
on a `running` or `paused` row, and `hasQueuedUnderCap(fairness)`. A store with `watchQueued` wakes the claimers when a row starts to wait as when
one is queued: the place it leaves is its child's.

**A mark is fenced by the lease token.** Refuse a call (answer `false`, change nothing) when `leaseToken` is lower than the row's `waiting_token`, or lower
than the token of the execution's lease row; and a `true` whose lease was released. Else write both columns. Keep `waiting_token` through claims,
requeues and ends. The token is enough on one premise the core keeps: a holder never writes `true` and then `false` under one token. It goes on only
after a `reclaim`, and that gives it the next token; the one exception is its last `false` before it releases the lease, and the released lease refuses
a late `true`.

Two late marks pass this check: a `false` after the next `true` of the same token, which holds the run's own child back at a cap of 1, and, where no
lease row is in the store's database, a former holder's `true`, which lets the tenant run one over its cap. The core heals both: a run that waits
writes its mark again at each renewal of its lease (every 7.5 s), and where the leases are in another database a run at work does so too. So a wrong
mark lasts one renewal at most. Expect the same call with the same values, answer `true`, and with `watchQueued` wake nobody when the row did not change.

**Find the tenant first, then its row.** A claim that sorts every queued row costs by the backlog. Index the queued rows by
`(depth DESC, tenant_id, queued_at, execution_id)` (roots: without `depth`), step from tenant to tenant by that index, and read one row of
each. The core's SQLite queues claim from 100 000 rows of 100 tenants in about half a millisecond that way. It still reads every waiting tenant, which a
store with a tenant per end user cannot afford at each claim: look first at the front of the queue, by an index on `(depth DESC, queued_at,
execution_id)`. No start is before the level's `V`, so the longest waiting row of the deepest claimable level whose tenant has `virtual_time <= V` there is the answer.
With 10 000 waiting tenants that is 0.2 to 0.9 ms in SQLite instead of about 10. It does not help `TenantLeastInFlight`,
whose order begins with a count: about 13 ms there.

### A cluster lease store: two backends (#1596)

A lease store on a cluster (`extends ClusterExecutionLeaseRepository`, as `RedisExecutionLeaseRepository` does) keeps rows in
two backends: the cluster's keys, and the database lease store's fence row it hands its marks to — an operator's pending
directive (`agboss_tree_fences.pending_steer`), the pause reason, the erasure's rows. Its own `static dataMap` says what the
cluster holds; `databaseDataMap()` gives the data map of the database store it was built over, and the erasure contract
declares both, so neither half needs a test-side subclass:

```ts no-check: a store package's test target — its connection, key reader and durable database are its own
erasureContract({
  name: "Redis",
  reset: () => space.reset(),
  world: async (seam) => ({
    stores: { leases: new RedisExecutionLeaseRepository(connection, seam.storeClock, seam.application, database) },
    // the cluster's keys AND the database's rows the store wrote: the steer's free text is only there
    rawRows: async () => [...(await keysAsRows(connection)), ...database.fenceRows()],
  }),
});
```

`rawRows()` must read both backends: a steer planted through the store and found in no raw row fails the plan case by name
(`leases.pendingSteer of t-a/o-1`), and a fence row whose collection no map declares fails the undeclared case. The core runs
the same target shape on SQLite (`tests/infrastructure/erasure-contract.cluster.test.ts`: the in-memory cluster double over the
SQLite lease store, the cluster store declaring a `cluster_leases` collection and the cached pause's `cluster_lease_marks`).

#### Erasing the cluster: `ClusterLeaseCoordinator.markErased` (#1601)

The cluster caches what `publishMarks` pushed it, and a pushed pause carries the operator's free-text reason. Every
coordinator implements `markErased(tree: ExecutionTree): Promise<void>` — required, so a coordinator that would keep the
reason after an erasure does not compile; one that caches no reason writes a no-op. It must:

- drop the tree's cached pause reason, keeping every other mark;
- mark the tree erased for good, so a later `publishMarks` of the tree keeps its marks without the reason — a push read
  from the database row before the erasure may land after it (Redis: the flag `e` in the marks hash, which `PUBLISH_MARKS`
  reads, never cleared);
- be idempotent, and reject when it cannot erase.

`ClusterExecutionLeaseRepository.markErased` owns the order: the database's `erased_at` is committed first, then the
cluster is erased whatever the database answered (a retry after a crash or a cluster outage gets `false` from the database
and still erases the cluster), and a cluster that fails rejects the call, so the erasure is not reported done and runs
again. A subclass no longer overrides `markErased` for it. The erasure contract proves it when the world's `rawRows()` reads
the cluster's cached marks: the core's target reads `InMemoryCluster.keptRows()`, and a coordinator whose `markErased`
does nothing fails the scope cases with `leases.pauseReason of t-a/o-1 @ cluster_lease_marks.pause_reason`
(`tests/testing/contracts/cluster-lease-erasure-sabotage.test.ts`).

`executionLeaseClusterContract` gives the pair one more hook, optional for compatibility:
`marksPublishedDuring(tree, act)` runs `act` and answers how many times the cluster was told the tree's marks while it ran,
read at the cluster and never through the lease store (`InMemoryCluster.pushesOf(tree)` for the double; on Redis, the messages
on `{prefix}lease-marks` naming the tree, received before a sentinel published after `act`). With it the contract proves that a
cancel bound to a hold's epoch (#1552) the database refuses publishes nothing — never held, its lift latched, held again past
its epoch — and a granted one publishes once; without it that case is skipped with the reason, never passed (a hook on one
instance's set only fails, `[store-conformance.probe-partial]`). The case that a refused bound cancel writes nothing — the
row's marks and the mirrored lease as they were — runs either way.

#### A take and a renewal need the database too (#1689)

The leases are the cluster's, the erasure's mark is the database's. Every take, renewal and reclaim reads the mark beside its
request to the cluster (`treeGoneOf`), and one that cannot read it confirms nothing. So while the database does not answer for
30 s, the instances lose their leases although the cluster is well; once it answers, the trees are taken over and go on.

### Interleavings: the explorer (#533)

`storeConformance` also registers `interleavings (<name>)` for a set with a lease store. It is a
deterministic scheduler over the set's fencing stores. Simulated instances take, renew, yield,
reclaim, release and finish a tree's lease, ask `leaseStateOf`, write the step's idempotent write and
move an outbound call through its protocol (read the intent, record it, recover it, claim the next
attempt, send, end it). The scheduler picks whose operation runs next and sends it only once the
store has answered the one before, so the order it chose is the order the store sees. That holds
for any store, a networked one included, with no free race.

- **The worlds**: every lease operation with `leaseStateOf`; the step's fenced effect; an outbound
  call handed over on one tree; and an outbound call under one business key from two trees. A set
  with a lease store and no outbound-call store (coordination stores, `without: ["fencedEffect",
"outboundCall", …]`) gets the lease world on its lease store alone, with no `leaseStateOf` step,
  and the two lease races (#694); before #694 it got no case at all. Each world runs twice:
  - **every schedule** of two instances, up to `interleavings.depth` steps (default 8; each state
    explored once, at the fewest steps that reach it);
  - **seeded walks** of three instances, `interleavings.walks` walks (default 200) of
    `walkDepth` steps (default 30). The seed is `interleavings.seed`, else `AGBOSS_EXPLORER_SEED`,
    else 533; it is printed in the case's name, and a failure reproduces from it.
- **Skewed clocks**: the second instance's own clock is off by ± lease/2, ± lease and ± 10 ×
  lease (the third's the other way), while the store decides by the run's time
  (`context.storeClock`). A store that decides by its caller's clock (`context.clock`) gives two live
  holders.
- **After every step** it checks:
  - `one-live-holder`: at most one instance trusts the lease at any moment (from when it sent the
    request, for the `remaining` the store answered), and no epoch is granted twice;
  - `no-stale-write`: no write, fenced read, renewal, yield or reclaim is accepted at a superseded,
    released, finished, closed (`LeaseClosed`) or expired token;
  - `one-effect-per-key`: the step's fenced effect writes one business row, whoever runs it;
  - `one-send-per-business-key`: the other system is charged once per business key (a send is made
    only while its sender trusts its lease, and lands only before that trust ends);
  - `no-takeover-of-finished-work`: no lease of finished work is granted again;
  - `store-error`: no operation throws anything but the fence's refusal.
- **A failure prints the minimal schedule**: every step whose removal still breaks the invariant is
  removed, and each step that is left is printed with what the store answered:

  ```text
  interleaving explorer (my store, lease world, 2 instances, exhaustive search): [one-live-holder] instance-2 was granted epoch 2 of tree-1 while instance-1 still trusts epoch 1 for 30000 ms: two live holders
  minimal schedule (2 of the 6 steps found):
     1. instance-1 acquire tree-1 → epoch 1, 30000 ms left
     2. instance-2 acquire tree-1 → epoch 2, 30000 ms left, taken over from instance-1 at 1
  ```

- **Both orders of every two-outcome race** (AC7, from agbossjs/postgres#9): `retire` against
  another instance's take past the lease, a release against a take, `leaseStateOf` against a take
  and against a `retire`, a write against its lease's hand-over, two claims of one attempt, an
  ending against a newer claim, two executions recording one business key, a claim against its
  hand-over. Each is run first-then-second and second-then-first, and each order must give the
  outcome the contract gives it.
- **An opted-out store** (#543): its fenced-effect and outbound-call worlds and races are refused
  (`[store-conformance.opted-out-store]`) unless the call accepts the opt-out, then skipped with the
  reason. The lease world runs as for any store.
- **What it does not reach**: whether one operation is atomic inside the store (a check, a round
  trip, then a write). It never runs two operations at once. The race cases above, and
  `faultSuite`, prove atomicity.
- **The budget**: `storeConformance({ …, interleavings: { depth: 6, walks: 100 } })`. A schedule
  starts from `reset()`, so a networked store pays one reset and one connection per instance for
  each schedule. The core runs 10 steps in memory and 5 on SQLite.
- **The floor** (#799): a set with a fenced-effect or outbound-call store — payment-grade fencing —
  is explored at least at depth 4 and 20 walks of 16 steps. Below that, its `store set (<name>)`
  case `explores its fencing stores at least at the floor (…)` fails, naming each field below it
  (`[store-conformance.interleavings-below-floor]`). `interleavings: false` leaves the explorer out:
  `interleavings (<name>)` then shows one skipped case, `not explored: the set gives interleavings:
false`, and a set with fencing stores fails the floor case too. Only a set of leases alone
  (`without` both fencing stores) may turn it off.
- **The time limit** (#590): each search case stops at `interleavings.timeLimit` (default 8 min;
  its case's timeout is 2 min more) or when its case is aborted, and then **fails** — "stopped
  after N schedules, M states because it reached its time limit; K left unexplored". It never
  passes on a part of its schedules, and it stops resetting the store, so a slow search cannot
  corrupt the cases after it. A finished search logs its counts (`[interleavings] … 666 schedules,
211 states`). On PostgreSQL, depth 5 explores the lease world in about 400 s: raise `timeLimit`
  or lower `depth` to fit CI.
- The core proves it bites (`tests/testing/contracts/explorer-sabotage.test.ts`). Each naive store
  fails with the invariant it breaks: leases on the caller's clock, a lease live through its expiry
  instant, a renewal whatever the time or from the old end, a `retire` that only releases, a
  `reclaim` that keeps the epoch, calls keyed by the step only, a claim that does not compare,
  effects that trust the current token, and effects on the caller's clock.

### An opted-out store and `storeConformance` (#543)

A fencing store that declares `leaseCheck: LeaseCheck.WithoutDoubleChargeProtection` in `static store` says it
reads the lease outside its write's transaction. That is the author's statement, and no case result
overrides it: such a store passes **no** fencing case, even when it would pass them all.

- **The opt-out is stated twice.** Without `acceptWithoutDoubleChargeProtection: true` in the call,
  every fencing case of that store fails with `StoreConformanceError`
  (`[store-conformance.opted-out-store] <Store> declares LeaseCheck.WithoutDoubleChargeProtection …`),
  and so does its `store set (<name>)` case.
- **With the flag, the fencing cases are skipped**, each with the note "store opted out of the lease
  check: no double-charge protection". The fencing cases are those only an atomic lease check
  passes: a stale, released or expired lease refused, the zombie's write racing the new holder's,
  and the outbound-call lease races. The set's suite shows `gives NO double-charge protection for
fenced effects` (or `… for outbound calls`) as a passing case, so every report carries it.
- **Every other case still runs** and must pass, and it can fail. Writes and replays, texts,
  business keys, rollback, and one write per key under concurrency are not waived by the opt-out.
  A check-then-write store that is honest about its lease still fails the races of two instances on
  one key.
- **The flag with no opted-out store fails** the case `accepts an opt-out only where a store declares
one`, so a sound set's report never reads as opted out.

<!-- snippet-context
import type { ExecutionAuditLogRepository, ExecutionLeaseRepository } from "@agboss/core";
import { storeConformance, type FencedEffectTarget, type OutboundCallTarget } from "@agboss/core/testing/contracts";
declare const redisLeases: () => ExecutionLeaseRepository;
declare const redisEffects: () => FencedEffectTarget;
declare const redisCalls: () => OutboundCallTarget;
declare const redisLog: () => ExecutionAuditLogRepository;
-->

```ts
storeConformance({
  name: "Redis effects",
  acceptWithoutDoubleChargeProtection: true, // its fencing cases skipped: never back payments with it
  stores: { executionLease: redisLeases, fencedEffect: redisEffects, outboundCall: redisCalls, executionAuditLog: redisLog },
});
```

`fencedEffectContract(target, { acceptWithoutDoubleChargeProtection })` and `outboundCallContract`
take the same option when they are run on their own. Run alone with the flag, the suite shows the
missing protection itself (#566): `gives NO double-charge protection: its store opted out of the
lease check (acceptWithoutDoubleChargeProtection)` passes for an opted-out store, so a report that
hides skipped cases still says it, and fails (`[store-conformance.opt-out-not-declared]`) for a store
that does not opt out. A store opted out through its parent class is opted out too; a subclass
that restates `LeaseCheck.Atomic` runs every fencing case.

### Faults: `faultSuite` (#484)

The contract suites prove the atomic steps on a healthy database, in one process. `faultSuite`
runs the store set under faults, in real processes: several `node` pods on one database, killed
(`SIGKILL`), stopped (`SIGTERM`), frozen (`SIGSTOP` / `SIGCONT`) and cut off their database (a TCP
proxy per pod). After each of its scenarios it checks that no fault turned into a second owner, a
second charge, a lost or doubled child, an undo on a hand-over or a tree that never ended.
[Guarantees across processes](Guarantees-across-processes) lists the scenarios and what each proves.

**1. The store set's module.** Every pod imports it. It exports `faultStores`:

- the store classes, as `@Application({ providers })` lists them;
- the storage they are on (`storage`: the backend and the driver's settings): the pod's database is the process variable `AGBOSS_FAULT_DATABASE_URL`, a reference in the settings;
- how the fixture's charge writes its business row in your fenced effect's transaction, and reads
  the committed rows back;
- `resolvesCommitByRetry` (#1017, optional, `false` when absent): `true` when your client retries a
  commit whose answer was lost and learns its real outcome (MongoDB's `commitTransaction` is
  idempotent per transaction). Scenario 23 then asks that one reset leaves the charge applied once
  with no hand-over, and scenario 23b — the retry's answer lost too — is the truly unknown commit:
  your store must read it as `StoreError.OutcomeUnknown`. Leave it out when a single reset is
  already unknown to your store (PostgreSQL, SQLite's held store): 23 asks the hand-over.
  Scenario 23c replaces the COMMIT's answer with a server error that is no reset (PostgreSQL:
  SQLSTATE 08P01, a pooler's `server conn crashed?`): an error after the COMMIT was sent is unknown
  unless it is proven that nothing was applied — a store that lists only resets fails it.
- `storeTime` (#799, required): what your fencing stores decide a lease's time by.
  `FaultStoreTime.Database` for a store that reads its database's own clock in each statement
  (PostgreSQL's `clock_timestamp()`, MongoDB's `$$NOW`, Redis's `TIME`), `FaultStoreTime.Host` for
  one on the process's clock (the core's in-memory and SQLite stores). The suite reads the run's
  history on it. A set without it does not start its pods (`[fault-suite.store-time]`). The
  declaration is **checked** (#959): the first pod of a run, at a `timeScale` above 1, takes two
  leases a real wait apart and reads how far the store's time moved. A declaration the rate
  contradicts (a store on its database's clock declared `Host`, or the reverse) fails the suite with
  `[fault-suite.store-time-mismatch]`. At `timeScale: 1` the two times are one rate: nothing to check.

Import from `@agboss/core/testing/faults` the types and `FaultStoreTime` only. A pod runs outside
vitest.

<!-- snippet-context
import type { App } from "@agboss/core";
declare function requirePgTransaction(): { query(sql: string, values?: unknown[]): Promise<unknown> };
declare class PgConnection { readonly pool: { query(sql: string): Promise<{ rows: { row: string }[] }> }; }
declare class PgLeases {}
declare class PgLeaseLog {}
declare class PgFencedEffects {}
declare class PgCalls {}
declare class PgRecords {}
declare class PgTrees {}
declare class PgHistory {}
declare class PgChildQueue {}
declare class PgPauses {}
declare class PgCheckpoints {}
declare function env(name: string): unknown;
declare function resolveConnection(app: App): PgConnection;
-->

```ts no-check: the stores, their connection and its transaction are the store package's own
// tests/faults/postgres.fault-stores.ts — imported by every pod
import { FaultStoreTime, type FaultStoreSet } from "@agboss/core/testing/faults";

export const faultStores: FaultStoreSet = {
  providers: [PgLeases, PgLeaseLog, PgFencedEffects, PgCalls, PgRecords, PgTrees, PgHistory, PgChildQueue, PgPauses, PgCheckpoints],
  // the leases expire by clock_timestamp(): the history is read at the real rate
  storeTime: FaultStoreTime.Database,
  storage: {
    backend: "postgres",
    settings: { kind: "postgres", url: env("AGBOSS_FAULT_DATABASE_URL") },
  },
  businessRows: {
    insert: async (row) => {
      // the effect's ambient transaction: your connection's `requireTransaction()`
      const transaction = requirePgTransaction();
      await transaction.query("INSERT INTO fault_business_rows (row) VALUES ($1)", [row]);
    },
    committed: async (app) =>
      (await resolveConnection(app).pool.query("SELECT row FROM fault_business_rows")).rows.map(
        (found) => found.row,
      ),
  },
};
```

Every store must be on the shared database. An in-memory default is not shared between processes,
so list each of: the lease, audit-log, fenced-effect, outbound-call, record, tree, history,
child-queue and paused stores, and the checkpoint saver.

**2. The suite**, in a vitest file of the store's own repository:

<!-- snippet-context
declare const url: string;
declare function freshSchema(): Promise<void>;
-->

```ts
// tests/faults/postgres.faults.test.ts
import { faultSuite } from "@agboss/core/testing/faults";

faultSuite({
  name: "PostgreSQL",
  storesModule: new URL("./postgres.fault-stores.ts", import.meta.url).pathname,
  database: { url, reset: () => freshSchema() }, // an empty database (and business table) per scenario
  shard: "env", // CI's parallel jobs: AGBOSS_FAULT_SHARD=k/n
});
```

- **`reset`** runs before each scenario. It gives an empty database, and the business table the
  set's `insert` writes.
- **The database proxy.** A `url` with a host and a port (`postgres://…:5432/…`) is reached through
  a proxy per pod, so a scenario can stall or drop one pod's connections. A file's path (SQLite)
  gets a store outage of the same two kinds, inside the pod.
- **`timeScale`** (default 1, the real clock) runs every pod's clock that much faster, from one
  origin, so a lease of 30 s lasts 30 s / `timeScale`. The core runs SQLite at 10. A store on its
  database's clock (`FaultStoreTime.Database`) keeps the real rate whatever the pods' scale, so run
  it at 1: its leases would outlast the scenario's waits. A real database should run at 1 at least
  nightly anyway: its round trips are real time.
- **`scenarios`** selects scenarios (and sabotages) by id. One test file per scenario makes a flake
  easy to probe (`node scripts/flaky-probe.mjs <file> 20`).
- **`shard`** (#831) splits the cases over parallel jobs: `{ index, count }`, or `"env"`, which
  reads `AGBOSS_FAULT_SHARD=k/n` (unset or empty: every case; a malformed one is refused). Every
  `count`-th case from the `index`-th, the scenarios then the sabotages: the shards of one count run
  each case once.
- **The sabotages** (#657, #658, #831) run after the scenarios: the fixture's payment integration
  broken on purpose (`FAULT_SABOTAGE_SCENARIOS`), each case passing only when the run breaks its
  invariant (`effects-once`: a second payment). They prove the suite bites on your database too.
  `sabotages: false` skips them — visibly.
- **Nothing is left out without a trace.** The first case counts what runs (`runs 22 of 89 cases:
  20 of 81 scenarios, 2 of 8 sabotages (shard 2/4)`), and every case a selection, a shard or
  `sabotages: false` leaves out is a skipped case with its reason.
- The scenarios run one after another. Each starts at most three pods and kills every pod it
  started at its end. With `AGBOSS_FAULT_DUMP_DIR` set, a failed scenario writes its pods' events,
  the store history and the pods' output there (CI's artifact).

**3. Hold points in your own process tests.** `withHoldPoints(Store)` is your store with the
store hold points (`StoreHoldPoint`) and the history. List it in place of the store. Then, in that
process, `processHoldPoints.arm({ point: StoreHoldPoint.LeaseAcquire, key })` holds the next
`acquire` of `key` before your store is asked, until `release(holdId)`.
`reportHeldOperations({ instanceId, onOperation, onHeld })` (#831) tells your test what the held
stores do — every operation's invoke and complete, named by `instanceId`, and every hold — and
returns the function that stops it. You write no hook of your own to force an order across
processes.

**4. Your own sabotages of the contract suites.** A broken store of yours (a check-then-write
acquire, leases on the caller's clock) must fail the rules it breaks. A failing suite cannot be
asserted in the run it fails, so put it in a fixture file and run it apart:

<!-- snippet-context
import { expect, it } from "vitest";
-->

```ts
// tests/contracts/sabotage.test.ts
import { runConformanceSabotage } from "@agboss/core/testing/contracts";

it("leases on the caller's clock fail one-live-holder", async () => {
  const run = await runConformanceSabotage({
    root: new URL("../../", import.meta.url),
    fixtures: ["tests/contracts/fixtures/sabotage.conformance-fixture.ts"],
  });

  expect(run.failedIn("interleavings (leases on the caller's clock)").length).toBeGreaterThan(0);
}, 600_000);
```

Every case comes back with its describe path, its state, its errors and a skip's reason. A fixture
that does not load, or one that registers no case, rejects: never an empty run that reads as
"nothing failed".

## The source of a live fork: `forkedFrom` and `forksOf` (#1621)

A live fork holds a copy of its source's data, so an erasure of the source has to find it. A lease store keeps that link on the
fork's fence row (the core's SQLite: `agboss_tree_fences.forked_from`, with a partial index on tenant and source):

- **`claimExecutionId` with `forkedFrom`** looks at the source in the transaction that claims the id. A source that is no
  known root of the tenant, or whose fence row the GC removed, is `ForkSourceGoneError`; an erased one is
  `ExecutionError.Erased`; one whose own keys, or the keys given with it, an unfinished erasure blocks is
  `ErasureInProgressError`. Nothing is written then. An id that is taken answers `false` and makes no fork. The source's row
  gets the owner and the thread given where it has none.
- **`forksOf(source, page)`** lists the forks of a tree, one step, erased ones included, in pages as `treesOfScope` does.
- **The GC** never removes a fence row that a fork which is not erased names, checked in the transaction that removes it.

A coordinator of a cluster (`@ClusterStorage`) keeps none of it: its lease store hands all three to the database. The cases are in
`executionLeaseContract` and, for the GC, `endedTreeMetadataContract`.

## The open roots of a thread: `findOpenRootsByThread` (#1609)

`app.cancel`, `app.stop`, `app.pause`, `app.unpause`, `app.steer` and the holds of a thread find its live execution by
`ExecutionRecordRepository.findOpenRootsByThread(tenantId, threadId)`. One that is missed runs on after its cancel was answered.

- **Which records**: those of the thread, in its tenant, that name a run (`run_id` is not null) and are `queued`, `running` or
  `paused`, of any workflow. All of them, with no limit: any number of ended records may come after one.
- **The order**: oldest first, those of the same instant in the order they were appended, as `lastTurns`.
- **What it answers**: an `OpenRoot` for each, with exactly `id`, `runId`, `threadId`, `tenantId`, `workflow`, `status` and
  `configVersion` (`null` when the record has none). Do not read the task, the answer, the stop reason, the route or the steps, and
  do not build it from `lastTurns`: a record whose texts are not readable must never refuse a cancel.
- **One read, on an index** of the open records, so its time does not grow with the thread's history:

```sql
CREATE INDEX execution_records_open_roots_idx ON execution_records (tenant_id, thread_id)
  WHERE run_id IS NOT NULL AND status IN ('queued', 'running', 'paused');

SELECT id, run_id, thread_id, tenant_id, workflow, status, config_version FROM execution_records
WHERE tenant_id = $1 AND thread_id = $2
  AND run_id IS NOT NULL AND status IN ('queued', 'running', 'paused')
ORDER BY seq; -- the store's own order of appending
```

Name the statuses in the statement as the index does: with parameters a planner may not use a partial index. MongoDB: an index on
`{ tenantId, threadId, status, seq }`, and a projection of the seven fields. The cases are in `executionRecordContract`.

## Ended trees' fence rows: `holdsDataOf` (#1689)

A tree's fence row (`agboss_tree_fences`) is the locator an erasure by owner or thread finds the tree's rows by — and, for
an owner, the threads its trees ran in. The retention sweep removes the fence row of an ended tree only when removing it
changes nothing an erasure finds, so it asks **every store an erasure reaches** first:

```ts
import type { ProbedTree, TreeDataProbe } from "@agboss/core/stores";

// ProbedTree = { tenantId, rootExecutionId, executionIds, threadId?, isUnused? }
export class MyFileStore implements TreeDataProbe {
  holdsDataOf(tree: ProbedTree): Promise<boolean> {
    return Promise.resolve(tree.executionIds.includes("kept-by-my-store"));
  }
}
```

Answer `true` while the store keeps a row an erasure would act on (deleted, tombstoned or cleared — never a `Keep`
collection) of the tenant whose `Root` key is the tree's root, whose `Execution` key is one of `executionIds` (or the
root), or — when `threadId` is given — whose `Thread` key is that thread. The thread is asked only when the fence row is
the last one of its owner and thread: a thread that outlives its trees (a `@Memory` thread, a ticker thread) keeps its
last fence row while any store holds its data. When in doubt answer `true`: a wrong `true` keeps a small row, a wrong
`false` lets an owner's erasure miss data.

- The core's SQLite stores derive it from their data map (`probingOn(connection, MAP)` from `@agboss/core/stores`'
  SQLite helpers: one `SELECT 1 … LIMIT 1` per collection keyed below the tenant). A SQL store does the same over its own
  tables; a MongoDB store one `findOne` per collection; an object store one listing per execution id (the core's S3 store).
- **A store that has to read all it keeps to answer** (a folder of files) also has
  `holdsDataOfEach(trees): Promise<readonly boolean[]>`, one answer per tree in their order, and reads once for the whole
  page (the core's local-disk store). It reads after the call, never from something it read before: the trees are marked by
  then. It is asked last, about the trees no other store holds; an answer that is missing counts as holding.
- **What is left of a swept thread is no data.** A record store that keeps a tombstone for a thread with an owner, so that
  nobody else claims its id, answers `false` for it: an erasure finds the tombstone by its own owner and thread keys, and
  counting it would keep one fence row for every owned thread there ever was.
- **Pauses are asked before the records**, and erased before them: the retention writes a closed pause's answer to the
  record store and then removes the pause, so in this order one of the two is always seen holding it. A store of your own
  that moves data between two stores needs the same: write there first, remove here second, and be asked here first.
- **A store without `holdsDataOf` counts as holding.** It stops the GC of fence rows for the whole application: the sweep
  says so once (`retention.fence-gc-blocked-by-store`, naming the store) and `agboss doctor` shows it under `retention`.
  Every store package (#1628: PostgreSQL, MySQL, MongoDB, Redis) needs the probe before its users' fence rows are
  collected.
- A lease store collects with `deleteCollectableFencesBefore(cutoff, limit, holdsData, isOver?)`. One that cannot (its leases
  are kept in a cluster, so no ended lease is swept) leaves the method out **and says why** in `keepsFenceRows`, a text; the
  contract fails a store with neither, and one with both, and proves on a store that declares it that nothing is collected
  and an ended tree's writes are taken. `holdsData(trees)` is asked about a page of marked trees at once and may answer for
  fewer of them — the look's budget is over: lift the marks of the ones behind, keep their rows, and go on with them at the
  next call. With `isOver` go on page after page until it answers `true`, a page gave nothing or every candidate was read;
  without it read one page. It removes a row only when its lease ended before the cutoff (stamped as
  `lease_ended_at` by `deleteEndedTreeMetadataBefore`) and its lease row is gone, it is neither erased nor held (P9:
  those stay for good), no unfinished erasure blocks its keys, `holdsData` answered `false` — and, checked again in the
  removal's own transaction, the row is still what was looked at, no lease was taken since, and the other row of the
  thread the look relied on is still there. The execution ids are never removed.
- **A lease key is an execution id, not always a root's.** A child that runs on another instance leases by its **own** id
  and gives that lease up un-retired when it pauses, for its resume to take. So `deleteEndedTreeMetadataBefore` resolves
  every lease key to its root (`execution_ids`: `execution_id` → `root_execution_id`, nested children too) and reads all
  three of the root, in the look **and** again in the removal: `isEnded` is called with the root's id, and `erased_at` and
  the hold are read on the root's fence row. Read by the child's id each of them says "nothing here", and a child that waits
  for a person longer than the horizon would be barred for good while its tree still waits for it. `ended_token` goes on the
  lease key's own id row, `lease_ended_at` only on the root's fence row (when the root's own lease goes), and the answer
  lists the lease keys removed.
- **A lease key its tenant never claimed stays, and is not asked about.** No tree is known for it, so nothing can say that
  tree ended, was held or was erased, and with no id row to keep the last token on, removing the row would let its tokens
  restart at 1. The price is one small row.
- **A child's lease keeps the root's fence row.** A child's fenced writes read the tree's marks (cancel, stop, erasure) on
  the root's row, so that row is no candidate while any execution of the tree has a lease row that is not retired — read in
  the look, as the tree is marked, and in the removal. A child that crashed and was never taken over keeps it for good. And
  once the row went, `acquire` refuses every execution of the tree, a child that never had a lease included.
- **Mark first, then ask.** Before it asks the stores the GC marks the root's `execution_ids` row (`fence_collected`, a
  value of its own sweep, see below) in one transaction, and reads the question in **that same transaction** — the tree's
  execution ids and whether another row of the thread is there: an execution claimed between two transactions would be
  missing from the question, and what is kept by its id alone (history, files) with it. From then on every payload write of the tree that already refuses
  an erased tree — a checkpoint, a tree key (`saveInTree`), a queued child, an execution history row, an execution-stream
  append, a pause, a pause's answer (`savePauseAnswer`, `markPauseAnswerNotTaken`), an execution record (`append`, `appendIfRunAbsent`, `stampExecution`), the thread
  a root is started for (`createThread` with `rootExecutionId`), its summary (`addSummary` with `rootExecutionId`), a paused run (`save`), an A2A follow-up
  (`saveMessageIfAbsent`) — is refused too (`ExecutionError.Erased`), so nothing lands between "holds nothing" and the removal.
  The removal deletes the row only while the mark is still its own; a store that holds the tree, a row that changed or a
  store that failed lifts the mark — only its own, and only while the fence row is still there — and the tree's writes
  are taken again. Two overlapping sweeps never lose a collected tree: the later mark wins, the earlier sweep removes
  nothing, and a mark is never lifted from a tree whose row another sweep removed. **No mark outlives its sweep, and no two
  sweeps ever share one.** A sweep that dies between the mark and the removal cannot lift its mark, and no page comes by a row
  that an open erasure blocks. So a mark says when it was set: `fence_collected = MAX(now, ABS(previous) + 1)`, `now` the store's
  time in ms. Each call starts by lifting every mark older than twice the lease (or as far in the future) whose fence row is still
  there, blocked and held rows included. A lift keeps the value as a negative number, so the next mark is greater even at the same
  moment: a slow sweep never finds its lifted mark again. The removal sets `0`: collected for good. "Being or was collected" is
  therefore `fence_collected >= 0`, never `IS NOT NULL`. Index the marks above 0 (SQLite: `execution_ids_fence_marks`, partial).
- **Every write that brings data of a tree looks at the tree's mark inside itself** (#1471): in one transaction with the row, on both
  stores of the core. What a stalled instance writes late — after an erasure's report, or after a GC's mark — is refused with
  `ExecutionError.Erased` and leaves nothing: no row, no activity time, no status history row. `erasureContract` has a refused case for each such
  write. The writes that change a row that is there (`complete`, a pause's changes, an A2A task's status) need no look, and must
  never insert one.
- Writers that read no mark: the first write of a request that has no execution yet — a new A2A task, a direct message, a mesh
  request. They are keyed by their **own** owner (the `Owner` key), so an erasure by that owner reaches them without the tree's row; a tenant's
  erasure reaches everything. The root queue's `enqueue` reads the erased mark alone and answers `erased`: its rows carry their own owner and thread.
- **Files are the exception**: a file is kept by its tenant and its execution, never by a person, so an owner's or a
  thread's erasure finds it only through the tree's fence row, and its store shares no transaction with the marks. So the
  framework looks after its own save: once the file landed it asks the lease store `treeGoneOf({ tenantId, executionId })`
  — `"erased"`, `"collecting"`, `"collected"` or `undefined`, for any execution id of the tree — and when the tree is over it
  removes that one file again (`FileRepository.deleteFile`) and throws `ExecutionError.Erased`. The erasure and the GC mark
  first and look for files second, so one of the two sides always sees the other. What is left is a save whose process died
  between the write and that look, or one a bucket applies after its client gave up: its execution has no record and no task,
  so the orphan sweep (`deleteOrphans`) removes it at its first look 30 minutes after it was saved. A tenant's erasure
  reaches it at any time.
- Fenced effects and outbound calls are lease-fenced: a write of a collected tree meets no lease row.
- **A fenced write of a tree whose lease row is gone is refused** (`ExecutionError.Fenced`), never let through for want
  of a row: a missing lease row is no lease. (A missing fence row alone refuses nothing: the lease row decides.)
- **A collected tree is never taken again.** As `deleteEndedTreeMetadataBefore` removes a lease row it keeps the lease's
  last token on the lease key's `execution_ids` row (`ended_token`; an id never claimed in that tenant keeps its lease
  row instead), and `acquire` of a key with no lease row and an `ended_token` is refused — so no token restarts at 1 for a
  zombie of the old token 1 to write under. When the fence row goes, the root's id row says so too (`fence_collected`):
  a tenant's listing of trees no key names leaves it out, and `requestCancel`, `requestStop`, `requestPause`,
  `recordSteer` and `markErased` of it write no fence row again. A `requestCancel` bound to a hold (`expectedHoldEpoch`)
  answers `false`: nobody holds a collected tree.
- **A fenced write compares the holder too** when its key names one (`EffectKey.holderInstanceId`, from the step's
  lease), and so does `leaseStateOf` when the asked lease names one (`OutboundCallLease.holderInstanceId`). This is
  **defence in depth**, resting on an `instanceId` unique per process: the guarantee is `acquire`'s refusal of a key whose
  lease the sweep removed, so no token is handed out again. A cluster mirror (`syncClusterLease`) refuses such a key the
  same way (`ClusterLeaseSyncOutcome.Retired`), and `claimExecutionId` (a child under a collected root: no new id) and
  `raiseFrameworkHold` (`ExecutionError.Erased`) write no fence row for a collected tree.
- **A store that removes leases says which ones** (#1876): `isLeaseRemoved({ tenantId, rootExecutionId })` answers `true` where
  `acquire` is refused for good because the sweep removed the lease or the tree's fence row, by the same condition, and `false` for a free,
  held or retired lease and an id never claimed. A call that waits for a lease asks it after each refused `acquire`; without the
  method it waits for ever for a lease that nobody can take.
- **An id nothing ran under is closed.** `app.enqueue` claims an id before the queue says whether its business key is new, so a
  redelivered webhook leaves one. The framework then calls `closeUnusedExecutionId`: in one transaction, and only when the id
  has no lease row and no `ended_token`, set `ended_token = -1` (it is never taken) and `lease_ended_at = now` on its fence row
  (the GC removes it past the horizon, asking the stores as ever). Without the method that row stays for good, one per
  redelivery. The id row stays either way: about 200 bytes on SQLite, against 360 for a fence row. When the GC asks about such
  a tree its question carries `isUnused: true`. Only the `-1` says so — never a token of 0, which a store may use for a lease
  row it seeded, and never a missing token: a queued run that another application accepted and has not taken yet has none.
- **Only its own trees.** Two applications may share a lease store and not their records or files. A tree with no record here may
  be alive there, and data no store here holds may be in a store of the other. So an application's sweep ends and collects only a
  tree whose build identity (`BuildStore.executionBuild`) it finds in **its own** records under its own name, or one that is
  `isUnused`; it leaves every other row, and `onTtlSweep` counts them (`notOurs`). The build identity goes **last**
  (`forgetExecutionBuilds`, after the fence row): it is the proof. A sweep that dies in between leaves it behind, and later looks
  find it with `BuildStore.unrecordedBuilds` — the application's build identities whose root has no record, in pages by tenant and
  root; a page looks at `limit` rows at most, so it may be empty and still carry `next` — and forget those whose tree `treeGoneOf` calls `collected`. The method is optional: without it such a row stays.
- **The lease sweep needs an index too.** A tree kept for good (`Ttl.Forever`) stays a candidate of
  `deleteEndedTreeMetadataBefore` at every look: read them in the order of the lease's end by an index of exactly the ended
  leases (SQLite: `execution_leases_ended` on `expires_at, tenant_id, root_execution_id`, partial), read `isOver` between
  candidates, decide a bounded number of them a call (the core: 1,000) and keep a cursor, so the next call goes on behind them.
- The retention runs beside the recovery of crashed executions, never in its way: a slow store delays the removal alone.
- The GC reads pages of 100 candidates (the look's budget is read between candidates), in the order of
  `lease_ended_at` (SQLite: the partial index `agboss_tree_fences_lease_ended`), and keeps a store's "holds" for a horizon:
  a held tree is asked about again only a horizon later, so an object store is not listed per execution at every tick.
- The "holds" verdicts are kept for at most one ask's page (`FENCE_ROWS_PER_ASK`), the oldest dropped first: a dropped
  verdict is only asked again.
- A SQLite file a build with this GC opened is stamped `111` or above (0.1.4: `119`); a 0.1.3 build refuses it (`StoreError.SchemaTooNew`), so no
  older instance ignores a collected tree's last token. `agboss db status` shows the step `tree-ends-fence-gc`
  (stop-required): stop the older instances first.
- Assumptions: `TREE_CLOCK_SKEW_MARGIN` (one lease, 30 s) bounds how far an instance's clock runs from the store's — the
  horizon is never below the lease plus it. A row written for the ended tree's thread between the answer and the removal
  by a new tree of **another** owner (which has a fence row of its own) stays found by its own owner.

`storeConformance` proves it: with an `erasure` target the set runs `tree data probe (<name>)` — each store says it holds
every planted tree's data (asked with its thread) and nothing of a tree never planted; one row alone in each collection is
found by each of its keys alone (the root without a thread, only a child's execution id, only the thread), so a probe that
ignores `executionIds`, answers only when the thread is given or forgets a table fails, by name; each payload writer
refuses a marked tree; and `eraseData({ ownerId })` /
`eraseData({ threadId })` act on the same rows of every store after a GC pass as without it; the lease store runs the GC's
cases in `ended trees' lease rows (<name>)` (erased and held rows kept, the thread locator, a takeover and the sibling row
racing the removal, the last holder's calls after it; a child's lease judged by its root), and the fenced-effect and outbound-call contracts each run `a late
write after the GC of the tree's rows`. Broken stores fail them (`tests/testing/contracts/fence-gc-sabotage.test.ts`, `tree-data-probe-sabotage.test.ts`).

## Methods added in 0.1.4 that a store must have

A store written for 0.1.3 does not compile until it has the new abstract methods. Run `storeConformance`
first. Besides those described above (`forksOf`, `treeGoneOf`, `findOpenRootsByThread`,
`markUndoBegun`, `relyOn`, `findOpen`, `requeueIfClaimed`):

| Contract | Method | What it does, in one atomic step |
| --- | --- | --- |
| `ExecutionLeaseRepository` | `beginUndo`, `finishUndo` | records and ends an undo on the tree's fence row under the caller's lease, so an undo and `app.stop` have an order |
| | `markedOf` | every mark of the tree's lease row in one read, from where the marks are written, never a lagging replica |
| `ExecutionHistoryRepository` | `recordOwedEffects` | writes what a wait of an ending tree still owes; a holder of an older lease token is refused |
| `ChildExecutionQueueRepository` | `findAllByTenantIdAndRootExecutionId` | every child of a tree that still has a row, in any status |
| `OutboundCallRepository` | `findByTenantIdAndIdempotencyKey` | what an operator reads before settling a call |
| | `settle` | a compare-and-set that ends a call outside its lease: exactly one of two settlements wins |
| | `pendingSince` | the count and the oldest of the pending calls started before a time |
| | `findByKeyAndAttemptOwner` | the intent one attempt owns, fenced as `findByKey` |

The exact rules are in the doc comment of each method, and `storeConformance` checks them.

## Checklist

- [ ] A lease's expiry is decided by the store's time (#533): the database's, read inside each
      statement, unless `StoreClock.source` is not `StoreTimeSource.Database` (a test's clock, a parameter) — never
      the caller's `Clock`. `acquire`, `renew` and `reclaim` answer `remaining`; the target is built
      from `context.storeClock`.
- [ ] `acquire` is one atomic step; `renew` / `release` / `yield` / `reclaim` / `retire` match the
      holder and the epoch, and succeed only when one row changed.
- [ ] A lease is live while `expires_at > now` in every statement, for its holder too (#534):
      `renew`, `yield`, `reclaim` and every fence check refuse it at its expiry, `acquire` takes it.
- [ ] A fenced effect's lease check, mark, key, business rows and result are one transaction. The
      work gets that transaction. A throw rolls everything back.
- [ ] Every outbound-call method is fenced. `markPending` / `markCompleted` / `markFailed` are
      compare-and-sets. `leaseStateOf` reads and closes in one step.
- [ ] `assertEffectName`, `assertBusinessKey` and `fingerprintErrorOf` (#538, #825: a business key's text — no control or
      format character, no lone surrogate, NFC; #547: no space but U+0020, single and inside; #556: nothing default-ignorable, private, a noncharacter, unassigned or U+2800) run at every fenced method's entry; a business key is
      stored and compared byte for byte — no case-insensitive collation, no trim, no normalization.
      Keys, replays and records use `effectKeyIdentityOf`, `replayedFromOf`, `storedKeyFactsOf` and `pendingOutboundCallOf`.
- [ ] The lease, fenced-effect, outbound-call and records stores declare `static store = { backend }` (one
      text for one database); a unit runner finds the lease store by it.
- [ ] The history store's `deleteExpired(cutoff, cutoffsByWorkflow)` reads both arguments, and the store declares
      `static store = { backend, sweepsByWorkflow: true }` (#1318).
- [ ] `findOpenRootsByThread(tenantId, threadId)` answers every `queued`, `running` and `paused` record of the thread that names
      a run, oldest first, by one read of an index that takes no text of a record (#1609).
- [ ] `findAllByTenantIdAndStatus({ tenantId, status, limit, after? })` pages on an immutable order
      of your own (a sequence, a row id) with an opaque cursor — never an offset (#825).
- [ ] `findAllPendingByCounters(counters)` returns `{ tenantId, idempotencyKey, cost }` for every
      `Pending`, non-erased call of every tenant whose `cost.counters` contains at least one counter
      matching `(budget, scope, key, period)`. Each call once; calls without `cost` omitted; empty
      `counters` returns `[]` (#1843).
- [ ] A pause's times are `Date`s in memory and `toISOString()` text (or a `timestamptz` / BSON `Date` column, never mixed
      with text) in the database; a text is read only through `instantOfText`, any other spelling is
      `StoreError.UnreadableRecord`; two times are compared with `sameInstant` / `isBefore`, never `===`; the
      transitions are `decideChange`, `resolveChange`, `reassignChange`, `timeoutChange` and the others of
      `@agboss/core/stores`, not copies of them (#1307, P6b); an Invalid Date is refused before the write
      (`assertPauseInstants`, `assertValidInstant`: `StoreError.UnreadableRecord`).
- [ ] `PausedExecutionRepository`'s page cursor reads a **monotonic sequence that is never reused**:
      a row's number is greater than every number given before, and a deleted row's number is not
      given again (SQLite: `seq INTEGER PRIMARY KEY AUTOINCREMENT`, not a bare rowid; a file
      rebuilt to gain it copies the old rowid into `seq`, so a cursor issued before keeps its place
      and skips no row). Without it a page after a cursor skips a row inserted behind it.
- [ ] The ledger takes `LedgerEntry` values only and calls `assertLedgerEntries(entries)` before
      it reads or writes anything (#817: a JS caller's record without a `ledgerId`, a `madeAt`
      `Date` or a `costUsd` amount is `StoreError.LedgerEntryInvalid`, nothing added); it keeps the
      dates and the mark to the millisecond, and refuses a cutoff that is no valid `Date`.
- [ ] The ledger keeps each entry with its `madeAt` and a pruning mark: `saveAll` reads the mark
      with the insert and refuses an entry made before it that it does not hold; the prune raises
      the mark and deletes in one atomic step (#771). The SQL is in agbossjs/postgres's
      `PostgresCostLedgerRepository` (a `FOR SHARE` of the mark row in the save's statement). The
      mark is seeded once and a missing one fails the save closed — never read as "never pruned",
      which counts a pruned entry saved again twice (#798).
- [ ] Every text and JSON value comes back as it was handed over, a NUL character included.
- [ ] `ping()` is one fast round trip.
- [ ] The lease store claims a live fork with its source, lists it in `forksOf` and keeps the source's fence row while a fork
      that is not erased names it (#1621).
- [ ] Every store an erasure reaches answers `holdsDataOf(tree)` (#1689) — `true` while it keeps a row an erasure would act
      on of the tree's root, its executions or the thread asked; without it the application's fence rows are never
      collected. A lease store that collects them (`deleteCollectableFencesBefore`) never removes an erased or held row,
      re-checks the row and the sibling row in its removal, and every fenced write of a tree with no lease row is refused; one
      that keeps them says why (`keepsFenceRows`). It answers `treeGoneOf` for any execution id of a tree.
- [ ] A lease store that sweeps ended trees (`deleteEndedTreeMetadataBefore`) resolves each lease key to its root and reads
      ended, held and erased of the root, in the look and in the removal; a key its tenant never claimed stays (#1689). It
      never removes more than `limit`, and goes on behind the trees it kept at the next call.
- [ ] A file store removes one file by its owner (`deleteFile`), the owner's others kept (#1689).
- [ ] `storeConformance` passes with every store the set has; the ones it lacks are in `without`.
      A store that opts out of the lease check passes only with
      `acceptWithoutDoubleChargeProtection: true`, its fencing cases skipped: it is not conformant
      for fencing and backs no payment (#543).
- [ ] `storeConformance` passes with every store the set has, the explorer included (#533), at or
      above the floor for a set with fencing stores (#799); its report's skipped cases are the
      contracts it does not claim and the capabilities it does not declare, nothing else; a store
      with `watchQueued` declares `StoreCapability.WatchQueued` (#831), a checkpoint saver with
      `latestByStep` declares `StoreCapability.LatestByStep` (#962), a pause store with
      `watchAnswered` declares `StoreCapability.WatchAnswered` (#1614).
- [ ] `faultSuite` passes on the set, against a real database, in CI, its sabotages included
      (#831). An opted-out set fails its `fences atomically …` case (#584).
      `faultStores.storeTime` says what the stores decide by (#799).
- [ ] The README lists the stores together, links this page, and says which backend they declare.

## An answer that wakes the workers (#1614)

`PausedExecutionRepository.watchAnswered(onAnswered, onBroken?)` is optional. Without it an answer that `app.enqueueResume` records on
an `Ingress` or `Api` instance waits for a worker's sweep, every 30 s. A store that has a push builds it like this:

- **Tell of a recorded answer, once.** `resolveByTenantIdAndPauseId` gets a seventh argument, `isForWorkers`. When it is `true` and the
  compare-and-set applied, the store sends `{ tenantId, rootExecutionId }`, once, after the write committed. When it is absent, or the
  write was refused, send nothing. Nor does any other write send one: `decide…`, `expire…`, `resolveOnPoll…`.
- **The signal never fails the answer.** The person's answer is the write; the signal is a hint, and a lost one costs a wait until the
  sweep. So a signal that cannot be sent is logged and `resolveByTenantIdAndPauseId` still returns the record. Never let it throw, and
  never put it where its failure rolls the answer back.
- **The tree's two ids and nothing else.** `rootExecutionId` is the tree's, never the `executionId` of the child that paused, and the tenant is
  the pause's own. Whoever has a pause's id may answer it, so it never travels in a notification.
- **`onAnswered` may be called for a tree that needs nothing.** It is called only after the commit, so the answer is readable by then.
- **Reconnect by yourself.** When the connection breaks, call `onBroken` once, open it again, and go on calling `onAnswered`. The
  instance logs it (`answers.watch-failed`); what was answered meanwhile is the sweep's. Reject only when the first open fails: the instance asks again 30 s later.
- **PostgreSQL**: `pg_notify` in a statement of its own after the update committed, on a channel of its own beside the child queue's,
  its error caught and logged; the payload is the two ids as JSON. Do not put it in the statement or the transaction of the update: a
  payload of 8,000 bytes or more is an error, and so is a full notification queue, which one listener stuck in a transaction is enough
  to fill, and either would take the answer back. Send nothing when the payload is too long, and watch `pg_notification_queue_usage()`.
- **MongoDB**: a change stream on the pauses for a document that becomes `resolved`. The stream sees the document and not the call, so the
  update also sets a field that says the answer is for the workers, and the stream filters on it; without it every poll and every
  `app.resume` would wake them all. Project the two ids only.
- **MySQL** has no push: leave the method out, and tell your users of the 30 s.

Declare `StoreCapability.WatchAnswered`: the group "an answer for the workers wakes them (#1614)" of `pausedExecutionContract` then runs.

## A knowledge-base backend (#1551)

A vector or hybrid database behind a `@Rag` is a `RagSource`, not a store of this page: it declares `static readonly
capabilities: RagCapabilities` (its lexical kinds, its vectors' `maxDimensions` and similarities, the fusions it runs
natively, whether it applies a `filter`), reads `options.retrieval` and `options.queryVector` in `retrieve`, embeds
only its changed chunks with `options.embedDocuments` in `index`, keys every row by the pair (`tenantId`, `scopeId`)
and implements `deleteScope` and `isEmpty` ([an index with no documents](Knowledge-bases#an-index-with-no-documents)) — then proves it with `ragSourceContract`, whose dense and hybrid cases run on what its
capabilities say ([Knowledge-bases → Hybrid retrieval](Knowledge-bases#hybrid-retrieval-1551)).
