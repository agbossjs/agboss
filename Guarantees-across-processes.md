# Guarantees across processes

The lease, fencing, recovery and the graceful stop are tested in one process and on one SQLite file
([Several instances](Several-instances)). This page is about what holds when **real processes** on one
database are stopped, killed, frozen or cut off. The fault suite (#484) proves it, and the same
suite runs on any store set ([Your own store](Your-own-store#faults-faultsuite-484)): the core runs
it on SQLite (several processes on one file), agbossjs/postgres on PostgreSQL. Every guarantee, the
assumptions it rests on and the checker that proves it are on [Guarantees](Guarantees).

## What the suite does

- **Pods.** Each pod is a `node` process running the fixture application on the store set under
  test. A pod shares nothing with the others but the database. The test drives each pod over its
  IPC channel, and every command is acknowledged.
- **Real faults:**
  - `SIGTERM` (a platform stopping the pod: it drains as `app.close()` does, in an application that listens for it — `handleSignals: true`);
  - `SIGKILL` (no hook runs, no lease is released);
  - `SIGSTOP` / `SIGCONT` (a frozen pod: no timer, no renewal, no write — then it runs on, late);
  - database loss: a TCP proxy per pod pauses (stalls), drops and restores the pod's connections.
    A store with no network (SQLite) gets a store outage of the same two kinds instead.
- **The fixture application.** One order is three steps:
  - reserve, which has an undo (`compensateWith`);
  - charge, an idempotent write that writes one business row in the effect's transaction;
  - pay, a call to the test's payment gateway (`Idempotency.sendOnce`) under the order's business key.

  A batch runs one order per child on any instance (`ChildPlacement.AnyWorker`).
- **No sleep decides an order.** Each step of a scenario waits for an event of a pod: a held
  operation, a takeover, an end. Named **hold points** stop an operation where the scenario wants
  it, until the scenario releases it:
  - a step's point (`step.charge.before`, `step.charge.after`: committed but not checkpointed);
  - a store operation, before the store is asked or after it answered (`lease.acquire`,
    `lease.renew`, `lease.retire`, `fencedEffect.write`, `outboundCall.leaseStateOf`, …);
  - a store's answer **lost** on its way back (`loseAnswer` at `HoldPhase.After`, #720): the
    operation took effect and is in the history, and its caller gets `StoreAnswerLostError`, as when
    the connection drops after the database committed;
  - the gateway's answer.

  Every wait is bounded and fails with what it waited for and what came instead.
- **Time.** The pods run on the application's `Clock`, with the lease the core uses (30 s). The
  core's own run scales every pod's clock ten times, from one shared origin, so the pods agree on
  every expiry. agbossjs/postgres runs on the real clock (since #533 the database's clock decides
  when a lease expires, so the wait for an expiry is real time there).

## The invariants

After every scenario, the checker reads the facts **through the public API only**:
- every root's kept record (`ExecutionHistoryRecord`);
- every tree's audit log (`app.auditLogOf`) and outbound calls (`app.outboundCallsOf`);
- the business rows;
- the gateway's requests and payments;
- every pod's observer events;
- the **history**: every operation of the lease, fenced-effect, outbound-call, child-queue and
  history stores, as an invoke and a complete, each with the machine's monotonic time.

A run fails with `FaultInvariantError`, naming each invariant it broke:

| Invariant | What must hold |
| --- | --- |
| `one-owner` | Each epoch of a lease is granted once, and epochs grow. A write the store accepted at token N came from the holder of epoch N, and a write at a token no grant of its key gave is a violation (#840: a forged or unrecorded token fails, never passes for want of a grant; a write counts on any answer but an error — `replayed` and an outbound call's `false` too, since the lease check comes first and a refusal throws). **No write is accepted at token N after epoch N + 1 was granted.** One takeover row per token. **A write whose pod died before the answer** (#876) is checked against the rows the store kept (each fenced effect's stored token, each outbound call's row): the row is that write's unless a write that **ran** and was answered at the row's token explains it — a replayed answer wrote nothing and explains no row (#959), so a stale write a store let through at the lease's current epoch is a `one-owner` violation on its own. |
| `finished-work-untouched` | No lease is granted for work whose lease was finished (#520). |
| `children-once` | Every order of a batch is one child of it, finished. Each child's queue row was completed once (`childQueue.complete` accepted once), and each finished child's end was heard at most once, never twice, by the pods' observers (#562; a pod killed between a child's completion and its announcement leaves the end unannounced, which is allowed). |
| `effects-once` | Each order execution that finished has one business row and at most one `Ran`; the other calls are `Replayed`, `Joined` or `Refused`. Each order was paid once at the gateway, reached it once, under one idempotency key, with at most one `Sent`. |
| `no-undo-on-hand-over` | A hand-over undoes nothing. A real failure undoes once. |
| `no-effect-after-cancel` (#909) | Once a tree's `requestCancel` answered (`lease.requestCancel`), no fenced write that ran, no intent recorded and no attempt claimed by a store operation **invoked after it** — except the tree's undo's (`isCompensation`); a write already open when it was asked may commit. |
| `a2a-tasks-once` (#811) | One execution per A2A task, its end for good: no state after a terminal one, one root under its id, nothing run by a task settled `a2a.start-lost`, no effect after a cancel it was told. |
| `notices-once-each-in-order` (#940) | Every closed pause is told to its listener: `opened`, then `closed`, each at least once; a notice heard twice has the same `deliveryId`. |
| `one-expiry-decision` (#941) | A pause is closed by one compare-and-set only, whatever raced: an expiry, an answer, a zombie. |
| `no-paused-root-with-closed-pause` (#941) | No root rests `paused` beside a pause that is closed. |
| `no-answer-after-deadline` (#941) | Every recorded answer of an expiring pause is dated before its deadline. |
| `no-framework-hold` (#1458) | The framework holds no tree (`lease.raiseFrameworkHold` is never asked): the pods of a run are one build on one store, so no fault makes what they restore unfit. |
| `trees-finish` | Every order finished (a declined one failed), and every batch finished, within the scenario's bound. |
| `linearizable` | The history has an order the sequential model of the fencing stores explains (#533). See below. |

The checker has its own failing cases, one per invariant (`tests/testing/faults/invariants.test.ts`).

### `linearizable`: the history against the sequential model (#533)

The history is checked in the Porcupine / Knossos way. Each store operation takes effect at one
instant between its invoke and its complete. The checker looks for one order of all of them, in
which every answer the store gave is the answer of the **sequential model** of the fencing stores
(`src/testing/contracts/models/`: the lease, its fence and scope mark, the fenced effect, the
outbound-call intents and their compare-and-sets). The property tests check the core's stores
against the same model.

- **Parts.** Operations that share no tree, scope or call are checked apart.
- **Unknown answers.** An operation that never completed (its pod was killed) or failed with
  anything but the fence's refusal may have taken effect or not.
- **Time.** The instants are read on the store's time: the machine's monotonic time times the rate
  the store set declares (`faultStores.storeTime`, #799): 1 for `FaultStoreTime.Database`, a store
  that decides by its database's own clock (PostgreSQL's `clock_timestamp()`), the pods'
  `timeScale` for `FaultStoreTime.Host`. So an early take of a live lease is no order either.
- **Order.** An operation that completed before another was invoked took effect first: every pod
  records on the host's one monotonic clock, so this order is exact. A slack (5 ms × the scale)
  widens only the instant the store's own clock decides at, never this order.
- **A failure** names the part, the longest order found and the operations none of which can follow
  it.
- **`linearizabilityOf(history, { timeScale })`** checks any recorded history.
- **Proofs.** It passes every scenario, the clock-skew ones included. It fails on hand-written
  histories (`tests/testing/faults/linearizability.test.ts`: an epoch granted twice, a take of a
  live lease, a renewal or a write after a newer grant, a take of finished work, two won claims). It
  fails on the recorded history of scenario 5b on a store without the fencing check, naming the
  zombie's write (`tests/testing/faults/recorded-history.test.ts`). The sabotage runs (5b, 5c, 5d,
  6b) fail it too.

## What the suite proves, scenario by scenario

Each scenario is a test of `faultSuite`. In the core it is `packages/agboss/tests/faults/<file>`.

| # | Fault | What holds | Scenario (file) |
| --- | --- | --- | --- |
| 1 | `SIGTERM` during a step that ends within the shutdown timeout | It drains: the tree finishes on that pod, which exits by itself; nothing is taken over | `s01-sigterm-drains` (`s01-sigterm.test.ts`) |
| 1b | `SIGTERM` with a shutdown timeout shorter than the step | The step is handed over (`ApplicationStopping`), the pod exits, another pod takes the tree over; one charge | `s01b-sigterm-shorter-than-step` |
| 2 | `SIGKILL` mid-step | Once the lease expires another pod takes the tree over (`Recovered`, from the killed holder) from its last checkpoint: the reservation is not made again | `s02-sigkill-mid-step` (`s02-kill.test.ts`) |
| 3 | `SIGKILL` after the charge committed, before its checkpoint | The step runs again with the same key: `Replayed`, one business row | `s03-crash-after-charge` (`s03-crash-after-effect.test.ts`) |
| 3b | `SIGKILL` after the gateway answered, before the checkpoint | The payment replays; the gateway saw one request | `s03b-crash-after-payment` |
| 4 | A lease expires while its pod lives: its renewals stall at the store | Past its last confirmed renewal the pod stops the step without charging (`LeaseLost`); another pod takes the lease over; the stalled renewals are refused | `s04-lease-expires` (`s04-lease-expiry.test.ts`) |
| 5 | `SIGSTOP` at the charge's write, `SIGCONT` after the new holder charged | The zombie's write is refused by the store (`ExecutionError.Fenced`); it hands over; nothing is undone | `s05-zombie-write-refused` (`s05-zombie.test.ts`) |
| 5b | The same, the zombie's write reaching the store **before** the new holder's | Refused by the store's lease check; the new holder charges once | `s05b-zombie-reaches-charge-first` |
| 5c | The same at the payment: the zombie frozen at its intent (`outboundCall.saveIfAbsent`), reaching the outbound-call store before the new holder's (#584) | Refused by the outbound-call store's lease check: a zombie records no payment; one payment | `s05c-zombie-reaches-payment-first` |
| 5d | The zombie frozen **after** recording its payment's intent (`Pending`, held right after `outboundCall.saveIfAbsent` answered) and before sending it, thawed after the new holder finished the tree (#608) | The new holder finds the intent of a lease that is no longer live, reconciles it with the gateway (not sent) and pays once; the zombie's renewal right before its send (`renewNow()`) is refused, so it hands over and never reaches the gateway: one request, one payment | `s05d-zombie-recorded-not-sent` |
| 5, 5b, 5c, 5d bounded | The same four freezes with the store-call bound on, as production runs (#1059): the frozen pod meets its overdue bound before its held call is answered, and logs `store.call-timeout` first | Each ends as its unbounded twin; with a broken store, 5d is red on the `linearizable` invariant alone (the zombie's stale renewing) | `s05-zombie-write-refused-bounded`, `s05b-zombie-reaches-charge-first-bounded`, `s05c-zombie-reaches-payment-first-bounded`, `s05d-zombie-recorded-not-sent-bounded` (`sabotage-bounded.test.ts`) |
| 6 | Scale-down (`SIGTERM`) while three children run on three pods | The stopped pod's child is reclaimed from its checkpoint by a live pod: no child lost, none run twice | `s06-scale-down-children` (`s06-children.test.ts`) |
| 6b | A pod frozen at its ask for another pod's child's lease, thawed after that child finished | The store refuses the finished child's lease in `acquire` itself; no takeover is written (#520 AC1) | `s06b-finished-child-not-taken` |
| 7 | A new pod joins while the busy pod's child waits in the queue | It claims and runs the waiting child; each child runs once | `s07-new-pod-claims-pending` (`s07-new-pod.test.ts`) |
| 8 | A pod loses its database (connections dropped) | It stops the tree it cannot renew and writes nothing; another pod takes it over | `s08-database-cut` (`s08-database-loss.test.ts`) |
| 8b | The database stalls until the lease expired, then comes back | The old pass does not continue; the tree is taken over again at a new token and charged once, at that token | `s08b-database-back-after-expiry` |
| 9 | `SIGKILL` after the request reached the gateway, before its answer | The next holder reconciles the pending call by its key (`Reconciled`); nothing is resent | `s09-crash-after-send` (`s09-crash-after-send.test.ts`) |
| 10 | One order paid by two executions, the first killed with its answer in flight | The second reconciles the first's pending call; the recovered first replays it: one payment, one request | `s10-one-order-two-executions` |
| 11 | A 10 s grace (Cloud Run) with `shutdownTimeout` below it | The pod hands over and exits in time; another finishes the tree | `s11-short-grace` (`s11-short-grace.test.ts`) |
| 11b | `shutdownTimeout` above the grace: the platform kills the pod mid-drain | Taken over once the lease expired; one charge | `s11b-shutdown-timeout-above-grace` |
| 12 | A real failure (the card declined), the pod killed mid-undo | The next pod finishes the undo (`Unwinding`): the reservation is released once, and the kept record lists it (#541) | `s12-real-failure-undone-once` (`s12-real-failure.test.ts`) |
| 12b | A real failure; the pod that undid the reservation frozen (`SIGSTOP`) right after it marked the undo done, before it failed the tree (#607) | The next pod takes the tree over (`Unwinding`), finds the undo marked done and fails the tree without releasing again: released once, by the frozen pod | `s12b-marked-undo-not-again` (`s12-real-failure.test.ts`) |
| 13 | A pod whose clock is ten leases ahead of the others (#533) | It never takes the lease a live pod holds and renews; that pod finishes its own tree, one charge — the stores decide expiry by the database's time | `s13-clock-ahead` (`s13-clock-skew.test.ts`) |
| 13 | A pod whose clock is ten leases behind, the holder frozen (#533) | It takes the tree over on time, from the holder's last checkpoint | `s13-clock-behind` (`s13-clock-skew.test.ts`) |
| 14 | The gateway charges and its answer is lost (a 502, an error of unknown outcome, #657); the pod killed in the failed tree's undo; the gateway forgets the key; the order paid again | The intent stays pending, not `Failed`; the next pod finishes the undo (`Unwinding`), the second tree reconciles the first charge by the order's reference (`Reconciled`): one request, one payment | `s14-ambiguous-answer-reconciled` (`s14-s15-key-expiry.test.ts`) |
| 15 | A gateway with no lookup whose key the call declares kept for less than a takeover takes (#658); the pod killed with its answer in flight; the gateway forgets the key | The next pod's recovery is told the key's age (`lookup.keyAge`, `attemptStartedAt`, the store's clock) and replays (`Reconciliation.notExecuted()`); the framework refuses the resend past the window of `OutboundRecovery.lookupWithin` (`OutboundCallError.Unreconciled`). The call declares `onUnknown: "fail"`, so the tree fails; by default it is held until the call is settled (#1843): one request, one payment | `s15-key-expired-not-resent` |
| 16 | The pod that hosts a batch hears no answer to two of its claims of a child: the store claimed the child for it, `Running`, and the answer was lost (#720; on PostgreSQL a claim statement that marked several rows and returned one) | The parent's watch has the pod reclaim the child; the lease it keeps for its own next claim goes back when that claim is lost too, and the next reclaim and claim run the child: once, and the batch ends. Before #720 the kept lease was renewed for ever with nothing running, and the batch never ended (with the fix reverted, 16 fails on `trees-finish`) | `s16-claim-answer-lost` |
| 17, 17b | A pod frozen while it accepts an A2A task (#811): after the task was saved, before its start (17); after the start kept the task's id, before its running record (17b) | Another pod's read settles the task `FAILED a2a.start-lost`: it fences the id (17), or asks for the tree's cancel first (17b). The thawed start is refused or stopped at its lease: no step runs, nothing is charged | `s17-a2a-accept-crash`, `s17b-a2a-id-kept-crash` (`s17-a2a-accept-crash.test.ts`) |
| 17, 17b bounded | An A2A start frozen before its claim, or with its claim applied and unanswered, and its pod thawed after another pod's read fenced the id (#1059) | 17: the id is fenced `FAILED a2a.start-lost`, the thawed pod's claim is given up and its late claim refused: no start, no step. 17b: the other pod's fence loses to the applied claim and writes the cancel request; the start is given up at its bound and never reaches its lease take. A cancel-blind start is shielded by the bound (pinned as passing); with the bound off both 17 and 17b keep the id again and fail | `s17-a2a-accept-crash-bounded`, `s17b-a2a-id-kept-crash-bounded` (`sabotage-bounded.test.ts`) |
| 17c | An A2A start's claim applied and never answered, the pod not frozen (#1059) | The start is given up at 15 s and settles the task itself, `FAILED store.call-timeout` (its outcome is unknown; an honest answer now beats a read repair later); no step; every read and a resend of the message say the same | `s17c-a2a-claim-never-answers` |
| 17d | An A2A accept that saved the task and never heard of it (#1059) | The accept answers `-32603` at the bound; another pod's read settles the task `FAILED a2a.start-lost` a start timeout later | `s17d-a2a-accept-never-answers` |
| 18 | A paused A2A task answered on one pod and cancelled on another (#811): the resumed pass is running (18); the cancel came first (18b); the resume was taken and its pass has not begun (18c); the pod that drained the answer dies holding the end (18d) | 18: the pass stops before the charge, the reservation is undone once, the task ends `CANCELED`. 18b: the late resume gets `-32004`. 18c, 18d: the tree runs nothing more and the task ends `CANCELED` | `s18-a2a-resume-vs-cancel`, `s18b-a2a-cancel-vs-resume`, `s18c-a2a-resumed-cancel-before-pass`, `s18d-a2a-drain-took-answer-cancel` (`s18-a2a-resume-vs-cancel.test.ts`, `s18b-cancel-on-b.test.ts`) |
| 19 | A pod killed (`SIGKILL`) around its order's pause (#959): while the tree is paused; right after its resume recorded the answer; while the resumed pass runs | A resume on another pod finishes the paused tree; another pod's recovery continues the answered one with the recorded answer; another pod takes the resumed pass over from its expired lease. Each order is reserved once, charged once and paid once | `s19-pause-kill-paused`, `s19b-pause-kill-answering`, `s19c-pause-kill-resuming` (`s19-pause.test.ts`) |
| 20 | A live holder between its A2A task's cancel request and its next lease renewal (the window of up to a lease the holder never read) reaches the charge's fenced write, held at `fencedEffect.write` while a `CancelTask` on another pod answers (#909) | The store refuses the write in the lease's transaction (`ExecutionError.CancelFenced`): nothing charged or paid, no gateway request, the tree unwinds as cancelled, the reservation undone once, the task `CANCELED` | `s20-cancel-at-charge` (`s20-cancel-at-payment.test.ts`) |
| 20b | The same at the payment: the charge committed before the cancel, the holder held at `outboundCall.saveIfAbsent` (#909) | The intent is refused, none recorded: the gateway got no request; the charge stands, the reservation is undone once | `s20b-cancel-at-payment` |
| 21 | A pod killed while it tells a listener that a pause closed (#940): holding the notice's claim (21); after the delivery, before the ack (21b); after the answer was committed (21c) | Another pod delivers it: once the claim lapsed (21), again under the same `deliveryId` (21b), for the first time (21c) | `s21-pause-notice-kill-after-claim`, `s21b-pause-notice-kill-after-delivery`, `s21c-pause-notice-kill-after-resolve` (`s21-pause-notices.test.ts`) |
| 22a | A store that never answers the charge's fenced write: held at `fencedEffect.write`, never released (#928) | The pod's call ends at its trust's end, it hands the tree over without releasing (`execution.lease-abandoned`) and charges nothing more; the other pod takes the tree over after the lease expires in the store and charges once; the held write, let go at the end, is fenced | `s22a-charge-never-answers` (`s22-charge-never-answers.test.ts`) |
| 22b | The same, after the commit: the write was applied and its answer never came (#928) | The other pod's `runOnce` finds the key and replays the stored result: `work` is not called, one charge | `s22b-charge-committed-never-answered` |
| 22c | The payment's `markCompleted` never answered, before and after the commit (#928) | One gateway charge; the pod logs `outbound-call.answer-unrecorded`; the other pod finds the intent `Pending` and reconciles it to the completed call, or replays it; nothing is sent again | `s22c-payment-answer-never-recorded` (+ the after-commit twin) |
| 22d | The payment's `saveIfAbsent` never answered, before and after the commit (#928) | Nothing was sent by that attempt; the other pod records and sends once, or finds the intent, finds it `notExecuted` and sends once | `s22d-intent-never-answered` (+ the after-commit twin) |
| 22e | A definite failure whose `markFailed` never answers (#928) | The row stays `Pending`; the other pod reconciles it before anything is resent: at most one charge | `s22e-failure-never-recorded` |
| 22f | A child's claim never answered (#928) | The claim ends at 15 s, the lost-claim path of 16 reclaims the child, it runs once and the batch ends | `s22f-child-claim-never-answered` |
| 22g | The database frozen under the pod while the charge's transaction is open (#928) | The pod's call ends within its bound and hands over; the other pod charges once, or replays | `s22g-database-frozen-mid-charge` |
| 22, sabotaged | An outbound integration that takes a timed-out `markCompleted` for a definite failure and resends; a fenced-effect wrapper that answers a timed-out write as done and goes on writing (#928) | Each fails its invariant on every store set: two gateway charges (`effects-once`); a stale write let through (`one-owner`) | `s22-sabotage-unknown-as-not-sent`, `s22-sabotage-unknown-as-done` |
| 23 | The charge's COMMIT applied and the connection reset right after, so its answer is lost (#1017): `DatabaseProxy.dropAfter` cuts the pod's link on a database over TCP, the held store loses the answer as a transport error where there is no network (SQLite) | The store reads it as an error of unknown outcome (`store.outcome-unknown`): the pod hands the tree over — no `.onError`, no undo, no failed record —, the other pod takes it over at the lease's expiry and replays the row (`Replayed`), one charge. A store whose client retries a commit and learns its outcome (`FaultStoreSet.resolvesCommitByRetry`, MongoDB's `commitTransaction`) has nothing unknown after one reset: there the charge lands once on the pod that made it, no hand-over | `s23-commit-answer-reset` |
| 23b | On a store set that declares `resolvesCommitByRetry`: the COMMIT applied, its answer lost, and the answer of its retry lost too (`DatabaseProxy.dropAfterRepeated`) — the outcome is truly unknown (#1017) | As in 23: `store.outcome-unknown`, the pod hands the tree over, the other pod replays the row, one charge. Skipped on a set that does not declare it | `s23b-commit-answer-reset-persists` |
| 23c | The charge's COMMIT applied and its answer replaced by a server error that is no reset (#1017): `DatabaseProxy.answerAfter` forwards the COMMIT, drops the database's answer, writes a PostgreSQL ErrorResponse (FATAL, SQLSTATE 08P01 `protocol_violation`, "server conn crashed?" — what PgBouncer sends when its server connection breaks) and ends the link; `node-postgres` raises it as a `DatabaseError` on the active COMMIT. Needs a database over TCP whose protocol the suite builds a frame for (PostgreSQL); skipped on a set without a link or one that declares `resolvesCommitByRetry` | As in 23: the store reads an error after the COMMIT was sent as unknown (a whitelist: only a proven non-applied error is definite), the pod hands the tree over — no undo, no failed record —, the other pod replays the row, one charge. A store that reads only a reset as unknown fails it | `s23c-commit-answer-protocol-error` |
| 23b, sabotaged | The same lost answers, the classifier off (a transport error read as a definite failure) | The reservation is undone for a charge the store holds: `no-undo-on-hand-over` fails | `s23b-sabotage-reset-as-definite` |
| 23, sabotaged | A fenced-effect store whose classifier is off: a transport error after the COMMIT read as a definite failure (#1017) | The step (no retries) fails and the reservation is undone for a charge the store holds: `no-undo-on-hand-over` fails on every store set | `s23-sabotage-reset-as-definite` |
| 24 | A pause expires (#941): the pod killed before the expiry's record (24) or after it (24b); a pod frozen before its compare-and-set (24c); a cancel while the expiry is recorded (24d); three pods at once (24e) | One decision, whoever makes it: another pod expires the pause or continues the closed one, and the order is paid once. The frozen pod's late write is refused; the cancelled tree ends cancelled and nothing is charged after it | `s24-pause-expiry-kill-before-record`, `s24b-pause-expiry-kill-after-record`, `s24c-pause-expiry-zombie-refused`, `s24d-pause-expiry-cancel`, `s24e-pause-expiry-decided-once` (`s24-pause-expiry.test.ts`) |
| 25 | A pod killed while it cancels a tree at rest: after the paused run was removed (25); after the durable request, and a second cancel comes (25b), nobody asks again (25c), or a late answer comes (25d) | The tree ends cancelled every time: by the sweep, which reads the mark, by the second cancel, or at the answer, which is never taken | `s25-cancel-resting-kill-after-drop`, `s25b-cancel-resting-kill-after-request`, `s25c-cancel-resting-kill-after-request-swept`, `s25d-cancel-resting-kill-after-request-answered` (`s25-cancel-resting.test.ts`) |
| 26, 27 | A step's writes are saved and the checkpoint after them never answers: before the charge (26a), after it (26b), with a child's answer saved (27a), with the second of two answers saved (27b) | The tree goes on from the saved writes: charged once, paid once, finished | `s26a-writes-saved-before-charge`, `s26b-writes-saved-after-charge` (`s26-writes-window.test.ts`), `s27a-child-answer-saved-put-held`, `s27b-second-answer-saved-resume-waits` (`s27-writes-window-pauses.test.ts`) |
| 28 | A pod killed after it recorded a pause's reassignment, before it sent the replacement | Another pod sends the replacement once; the old pause's id answers nothing | `s28-pause-reassign-kill-before-send` (`s28-pause-reassign.test.ts`) |
| 29 | A resume's `running` mark that lands late, on a tree that rests again (29, 29b), or whose pod is killed after the mark, with the answer recorded (29c) or not (29d) | The record says `paused` while the tree rests; each answer is taken once and the order is charged once | `s29-late-running-mark-on-a-rest`, `s29b-late-running-mark-pod-killed`, `s29c-killed-after-mark-and-answer-before-lease`, `s29d-killed-after-mark-before-answer` (`s29-late-running-mark.test.ts`) |
| 30 | A cancel while the tree parks under an `Immediate` pause (30), and a resume after its cancelled end (30b) | The tree is undone once, on a lease above the pause's fence, and ends cancelled with nothing charged; the late resume is refused (`PauseError.Closed`) | `s30-cancel-while-parking`, `s30b-resume-after-cancelled-end` (`s30-cancel-while-parking.test.ts`) |
| 31 | A charge declined just before an `Immediate` pause reaches its holder (#1700) | The failure is kept: the tree ends failed once and is undone once above the fence, and the declined charge is never run again | `s31-failed-charge-vs-pause` (`s31-failed-charge-vs-pause.test.ts`) |

**The scenarios bite.** A broken store — a sabotage — must fail the scenario that targets it.
These permanent negative tests prove it (`tests/faults/sabotage.test.ts`):
- A fenced-effect store with **no fencing check on the business write**: its writes go in at the
  lease's current epoch. It fails 5b on `one-owner`, because the zombie's write was accepted after
  the new epoch was granted.
- A fenced-effect store that **accepts a forged token** (#840): the write's token is one no lease
  was ever granted at, and it goes in at the lease's current epoch. It fails 1 on `one-owner`,
  because the history holds a write no grant explains (before #840 the checker skipped it, and only
  `linearizable` failed).
- A lease store whose **`retire` is a plain `release`**: it fails 6b on `finished-work-untouched`,
  because the frozen pod was granted the finished child's lease.
- An outbound-call store with **no fencing check on the payment's intent** (#584): it fails 5c on
  `one-owner`, because the zombie's intent was accepted after the new epoch was granted.
- A lease store whose **renewal says yes to a lease that is over** (taken over or expired, #608):
  it fails 5d on `effects-once` and `linearizable`. The zombie's `renewNow()` right before its
  send passes, so the order reaches the gateway twice (the gateway's own idempotency key makes it
  one payment, but the framework sent twice), and the stale renewal fits no sequential order.
- A fenced-effect store that **lets a stale token through at the lease's current epoch and kills its
  pod before the answer** (#876, #959; `s05e-zombie-dies-unanswered`): built from the set's own
  fenced-effect store, so every set runs it. The store's row keeps the write at the epoch it was let
  through at, the new holder replays it, and only `one-owner`, reading the rows, tells it. The case
  waits for the zombie's exit, not for the release's ack (on an async store the ack returns before the
  write runs).
- A pause store that keeps no paused run, a record store that forgets a resting root's
  `paused → running` mark, and a pause store that loses the answer it recorded (#959): 19, 19b and 19c
  fail `trees-finish` — the tree is never continued (`tests/faults/s19-pause.test.ts`).
- A tree store that **forgets every undo's done mark** (`@agboss/compensated/…`, #607): it fails
  12b on `no-undo-on-hand-over`, because the next pod releases the reservation a second time.
- A payment integration that takes **every gateway error for a definite failure** (as before
  #657): 14 fails on `effects-once` — the lost answer's intent is `Failed`, the second tree resends
  it after the gateway forgot the key: two requests, two payments.
- A replay-only payment whose `notExecuted()` is **trusted as a lookup** (#658, #795:
  `OutboundRecovery.permanentLookup`, no window; `s15-sabotage-replay-trusted-as-lookup`): 15 fails on `effects-once` —
  the next pod's replay of the expired key is a new charge. Both run on the real store set
  (`FAULT_SABOTAGE_SCENARIOS`, `@agboss/core/testing/faults`): `faultSuite` runs them after its
  scenarios on every set (#831), each case passing only when the run breaks `effects-once` —
  `sabotages: false` shows them skipped, never passed.
- A lease store whose **cancel mark never lands** (`requestCancel` answers and writes nothing, #909 —
  the fence reverted): 20 and 20b fail on `no-effect-after-cancel`, because the held write or
  intent was accepted after the cancel answered.
- A lease store that **keeps an A2A task's id twice** (#811): 17 and 17b fail on `a2a-tasks-once`, because two starts
  hold one id. The late start still runs nothing: the read that settles the task cancels its tree beside the fence of the
  id (#1609). With a tree store that **never reads a cancel request back** as well, both fences are gone, and the same
  scenarios also fail because a task settled `a2a.start-lost` ran the order's steps.

**A set that opts out fails the suite.** Before its scenarios `faultSuite` runs `fences atomically:
no store declares LeaseCheck.WithoutDoubleChargeProtection` (#584): a set whose fenced-effect or
outbound-call store declares the opt-out fails it with `[fault-suite.opted-out-store]`, naming the
stores. Its scenarios may well pass, since none of their races hits the gap, but such a set
protects no payment ([Your own store](Your-own-store)).

**What the suite leaves to `storeConformance`.** The scenarios look for a second owner, a second
charge, a lost or doubled child, an undo on a hand-over and a tree that never ends. A store that
breaks a rule without causing any of these passes them. Example: a fence or a `renew` that ignores
the lease's expiry while nobody has taken the lease yet. The holder's own fencing stops it first,
and no other owner exists at that moment. The boundary cases of `storeConformance` (#534) catch
such a store, so run both.

## Your own workflow's seams — `verifyCrashRecovery` (#1623)

The fault suite proves the stores on its own fixture, across real processes. An application proves
its *own* `Idempotency.runOnce` and `Idempotency.sendOnce` calls (its `send` and its `reconcile`)
with `verifyCrashRecovery(Application, { setup, execute })` from `@agboss/core/testing`: in process,
at `$0`, on the virtual clock, with the same invariants.

1. A clean run discovers every seam the execution reaches (`kind`, `name`, `occurrence`). Zero seams
   fail closed — `[chaos.no-idempotency-seams]` — unless `allowZeroSeams: true`.
2. For each seam and phase, a fresh run of two instances holds `apps[0]` there:
   - `runOnce`: after its effect committed, before the step checkpoints;
   - `sendOnce`: after its intent is recorded (`OutboundSaveIfAbsent`), and after `send`, before
     `OutboundMarkCompleted`.
3. It freezes `apps[0]`'s lease and moves the clock until `apps[1]` took the tree over and ended it.
4. Only then is `apps[0]` let go and thawed. Its late continuation must be refused
   (`ExecutionLeaseLostError` or `ExecutionError.Fenced`), and its rejection is settled before
   anything is read.
5. Each scenario then checks:
   - effects once: each seam's `execute` and, under a lookup recovery, each `send`, and every
     `recordSideEffect(key)` no more often than the clean run;
   - no undo twice;
   - a takeover with a newer token;
   - the tree ended, with the same `{ status, finish, output }` as the clean run, read from both
     runs' root `onExecutionEnd`.

The first broken invariant throws `CrashRecoveryViolationError` (`[chaos.duplicate-side-effect]`,
`[chaos.undo-twice]`, `[chaos.zombie-not-fenced]`, `[chaos.tree-unfinished]`,
`[chaos.output-mismatch]`, `[chaos.seam-not-reached]`), naming the seam and the phase.

A replay recovery (`OutboundRecovery.replayWithin`) resends under the same key by design: its
`send` count is reported and the provider's dedupe is yours to prove with `recordSideEffect`.

What it catches, in its own tests:
- a receipt mailed outside any fence;
- a `reconcile` that answers "not executed" after the charge, which sends twice;
- an undo whose refund mail is not fenced, which runs again after the takeover.

## What is left to the application and to downstream systems

The suite proves the framework's side under the faults above. These parts are yours (for payments,
scenario by scenario: [Payment scenarios](Payment-scenarios)):

- **The other system's idempotency.** A call through `Idempotency.sendOnce` is recorded before it is sent.
  It is never resent while its outcome is unknown — a crash before the answer, an SDK error that
  is not a definite failure: it is recovered instead (scenarios 9, 10 and 14), and a replay past
  its `replayWithin` or `lookupWithin` window is never sent (scenario 15): by default the execution is held until
  a person settles the call (`onUnknown`, #1843). That needs a gateway that:
  - deduplicates on `call.idempotencyKey` (G1);
  - can be asked by that key (G2);
  - keeps the key longer than your longest outage (G3).

  See [Payment gateways](Payment-gateways). A send that hangs past its `timeout` plus a lease
  can meet a recovery and a resend; then only G1 prevents a second charge.
- **Side effects outside the fence.** A plain HTTP call, a mail or a write to another database in
  a step that does not go through `Idempotency` happens **at least once**. A
  step runs again after a crash before its checkpoint (scenario 3). Make it idempotent at the other
  end, or put it behind `Idempotency`.
- **Crash recovery is not saga compensation.** A crash, a stop, a lost lease or a refused write is
  a **hand-over**: the next holder continues the tree from its last checkpoint, and nothing is
  undone (scenarios 1–11). An undo runs only on a real failure: an uncaught error, a cancel, a failed
  join (scenario 12). Model "the payment failed" as a failure, never as a crash.
- **An undo runs only while its holder holds the tree** (#605, #640). The holder checks its own
  fence (`assertHeld`, local, on its monotonic clock) twice:
  - before the undo starts, so a holder already past its lease reports no `onCompensationStart`;
  - right before the undo action runs, after the undo's `onCompensationStart` and the action's
    `onActionStart`, with nothing awaited between that check and the action.

  Those observers are awaited one after another, and each event is masked first, which is a model
  call under a policy with a `model`. So a holder can spend longer than its lease there. A
  holder whose tree another instance took over and undid undoes nothing when it goes on, even
  before its expiry timer fires: it hands over at the undo (`HandOverSite.Compensation`).

  **Every action runs only while its holder holds the tree** (#662): an action's visit — the undo
  action a side path runs (`.onError(DeclinedError, toAction(RefundAction))`) and any forward
  step — checks the same fence right before `execute`, after its awaited `onActionStart`, with
  nothing awaited in between. A holder held there past its lease runs nothing; it hands over at
  the step (`HandOverSite.Step`) and the new holder runs the action. What is left is the action
  itself, from its start to its own write, as for an undo.

  What is left is the undo action itself, from its start to its own write. A holder frozen inside
  it, past its lease, goes on writing. An undo whose external system checks the fence closes that
  window: `Idempotency`, or a write that checks `executionContext.fence`. The
  undo's key is `<step key>:compensation`. This is narrower than before #640, when the window also
  held the awaited observers. It is still not the same as `send`'s: `send` calls the other system
  right after its check, while an undo action is your code and may await anything before it writes.
- **An undo marked done never runs again** (#607). Every automatic undo is marked done in the
  tree's store (`@agboss/compensated/<key>`, `saveIfAbsentInTree`) right after it succeeded, before the
  next undo starts and before what it closed is written anywhere else; whoever takes the tree over
  reads the entries through the marks first and skips what is marked. This holds for every path
  that undoes on its own: a failed join's (its launch run again from the last checkpoint finds the
  booking undone, and the join's update closes it, so a side path's finish never commits it), a
  root's (failed, cancelled, out of budget), a child's on either placement, and a recursion level's.
  What is left is one window: a holder that stops after its undo action and before the mark. The
  next holder runs the undo action again, **under the same key**. So an undo is at least once, as
  any step is, and exactly once when its effect is fenced by that key (`Idempotency.runOnce` or
  `sendOnce`). A refund behind `Idempotency.sendOnce` is paid once whatever instance stops where.
  The core proves every path, frozen at four points (in the undo action before and after its
  effect, before and once its mark is written), with one and two takeovers and the frozen holder
  thawed right after the takeover or after the tree ended
  ([`undo-once.matrix.test.ts`](https://github.com/agbossjs/agboss/blob/main/packages/agboss/tests/app/undo-once.matrix.test.ts));
  scenario 12b proves it across processes.
- **The platform's grace period.** Set `shutdownTimeout` below it (Cloud Run: 10 s; Kubernetes:
  `terminationGracePeriodSeconds`). Then a stopping pod hands its steps over in time (scenario 11).
  Above it, nothing is lost, but the tree waits for its lease to expire before it moves again
  (scenario 11b).
- **The store's atomic steps.** The suite runs your store under faults. The atomic steps themselves
  are proven by `storeConformance` ([Your own store](Your-own-store)), and the fencing stores must
  share one transactional backend.
- **Clocks.** The pods of a run share one origin. Scenario 13 skews one pod's clock ten leases
  either way (#533). The stores decide expiry by the database's time, so the holder's fencing needs
  its clock to *run* at the right rate, not to be set right (Several instances → the lease).

### What a reader of the records should know

- An observer hears a tree's end (`onExecutionEnd`) **before** its kept record is saved. A reader
  that acts on the event and then reads the history may find the record not yet saved. The suite
  waits for the history store's `save` before it reads.
- A child's end is heard **at most once** (#562). It is announced only by the pass that ended the
  child, and only while that pass still holds the tree's lease:
  - an `AnyWorker` child's `onExecutionEnd` by the worker whose completion of the child's queue
    row won, on **that worker's instance**, not on its parent's;
  - an `AnyWorker` child the worker stopped because its tree was cancelled or ended, whose row went
    with the tree, by that worker (`onExecutionError`, `ExecutionCancelledError`);
  - a child on its parent's instance by the parent's pass that ran it to its finish or its failure;
  - a remote child's failure by the parent's pass that saw it happen; the child's undo runs there.

  No order is promised between a child's end event and the parent's continuation. On the worker's
  instance, the in-process wake of a parent waiting on an `AnyWorker` child comes after the
  announcement; the parent's 1 s fallback look, or a parent on another instance, can read the
  finished row first and end the root before the child's end is heard.

  A pass that re-enters the parent's step after a takeover finds the end already there and
  announces nothing. A holder whose lease is no longer live (frozen past it, taken over) stops at
  the announcement, as at any write.
- **A failure, once announced, is the child's end** (#596). Before announcing a child's failure, the
  pass claims it in the tree's store (`@agboss/child-failure:<childExecutionId>`,
  `saveIfAbsentInTree`: one caller wins) and checks its fence again after that round trip. Of every
  pass that sees the failure, only the winner announces it: the first, one that finished an
  interrupted undo, or a re-entry that ran the failed step again. A re-entry that finds the claim
  repeats the failure without running the step. A step that would now succeed (a dependency that
  recovered) never turns an announced failure into a finish, and the root's outcome follows the
  announced one. The repeated failure carries the error's durable record, as the undo's mark does.
- **Every holder takes the same side path** (#598). `.onError` matches a failure by its class's
  code line: the `static code` of the class and of each class above it, else the class name. A
  failure that crosses a takeover or an instance keeps that line with its message and causes (its
  record, `errorRecordOf` without `details`): a child's claimed failure, an undo's mark and an
  `AnyWorker` child's queue row. The instance that rebuilds it routes it as the instance that saw
  it did: a side path on `StepError.Child`, on `StepError` or on the child's own
  `PaymentDeclinedError` through the cause, whichever holder runs the parent. The rebuilt error is
  not an `instanceof` the project's class, so route on the class, never test it in a step. A cause
  chain is cut at 32 causes and at its first repeat, the same way wherever its record is made. A
  mark or a row written before 0.1.1 has no record: on every instance it is an error with the
  message only, which no project class matches. Give a class a side path routes a `static code`:
  a class name can change with a bundler, and two builds would then route apart.
- **The window.** A holder that freezes or crashes between the child's durable end and its
  announcement leaves the end unannounced: the new holder only reads it. That window is:
  - for an `AnyWorker` finish, between the worker's completion of the row and its observer call;
  - for a child on the parent's instance, between the child's last checkpoint (or the claim of its
    failure) and the parent's observer call. A failure nobody has claimed yet is no longer in the
    window (#596): the new holder runs the step again, sees the failure, claims it and announces it;
  - for a remote child's failure, the whole time from the failure until the waiting parent reads it,
    if its holder is lost meanwhile.

  The tree's own end is still heard: the root's `onExecutionEnd` or `onExecutionError` comes from
  the holder that ends the tree. It is heard **at most once** too (#597): announced only while that
  pass still holds the tree's lease. A holder that froze right after the tree's end became durable
  (its finish checkpoint, its failed step's error) finds its lease taken over when it thaws, stops
  at its own fence (`ExecutionLeaseLostError`, its call rejects) and announces nothing; the instance
  that recovered the tree announced it. The window is a holder frozen between that look and its
  observer call. An observer that must not miss a child's end reads the tree's
  record (`result.children`, `ExecutionHistoryRecord`) at the root's end.

## For a store author

Run `faultSuite` beside `storeConformance`: [Your own store](Your-own-store#faults-faultsuite-484).
The run's history (`OperationHistory`: every store operation's invoke and complete) and the hold
points (`withHoldPoints`) are the tools #533's interleaving explorer and linearizability checker
build on.
