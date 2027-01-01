# ADR-0045: Execution roles and a durable root queue

Status: accepted (#1614; the spec answers of the maintainer on #1614 and the answer on a keyed replay of a cancelled root). Builds on
ADR-0040 (the hold), ADR-0042 and ADR-0043 (the build, the resume proof), ADR-0044 (online `N-1` schema safety), and on the
child queue of #333. The scheduler (#1615) and the fairness of tenants (#1616) build on it.

## Context

Every instance of an application ran every background duty: it claimed `AnyWorker` children, ran the 30 s recovery sweep, ticked
the 5 s pause timers and beat `agboss_build_instances` as a worker. A root execution could only start in the process that called
`app.execute`, which then held the tree's 30 s lease. Four deployments need one attested build (ADR-0042) to run in four shapes:

1. a request-billed or stateless **front** (AWS Lambda, Cloud Run with request-based CPU, a webhook gateway): no CPU outside a
   request, so no lease may be held, no loop may run, and a request must be accepted in milliseconds;
2. a long-lived **API pod** that serves `app.execute` and `app.resume` in the foreground, without its CPU and step slots
   being taken by queue claims, `@Schedule` firings or recovery sweeps;
3. a **worker pool** that scales out and to zero (#786) on queued and recoverable work alone;
4. the **single service** that does it all, as today.

## Decision

1. **`ExecutionRole` is an option of the instance, not of the build.** `createApp(App, { role })` takes `All` (the default),
   `Ingress`, `Api` or `Worker`; `app.role` reads it. It changes neither `configHash` nor a `ResumeSnapshot` nor `buildId`: the same
   artifact runs in every tier, and a deployment that changes a role is not a deployment of a new build. A value outside the four is a
   `ConfigError.Option`.
2. **The matrix.**

   |                                                                     | `All`  | `Ingress`                      | `Api`                         | `Worker` |
   | ------------------------------------------------------------------- | ------ | ------------------------------ | ----------------------------- | -------- |
   | `execute`, `resume`, `unpause`                                      | yes    | `ExecutionError.RoleForbidden` | yes                           | yes      |
   | `enqueue`, `enqueueResume`                                          | yes    | yes                            | yes                           | yes      |
   | `cancel`, `stop`, `pause`, `steer`, `eraseData`, reads              | yes    | yes, without a lease (below)   | yes                           | yes      |
   | recovery sweep, pause timers, child and root claims, isolated forks | yes    | no                             | no                            | yes      |
   | `agboss_build_instances` row                                        | worker | none                           | beats with `isWorker = false` | worker   |

   `Ingress` registers its build (`registerBuild`: an enqueued root carries its provenance) and writes no liveness row. `Api` beats
   with `isWorker = false`, so `buildLook` never counts an API-only fleet as background workers able to continue a resting
   checkpoint. `checkLiveness()` omits `recovery-loop` and `pause-timers` where the role starts no such loop.

3. **`Ingress` never holds a tree lease and never runs user code or an undo.** `cancel` and `stop` of a queued root withdraw its
   row and end its record; of a running or paused root they write the durable cancel request (a mark on the tree's fence row), and
   the holder, or a worker's sweep for a paused tree, ends it. `eraseData` opens the durable job — an erasure block from that
   moment — and answers `running`; a worker's sweep runs both phases. `unpause` returns an `ExecutionOutput` that only a run
   under the lease can build, so it is `RoleForbidden` like `execute`.
4. **A durable root queue in `@DatabaseStorage`.** `RootExecutionQueueRepository` (`root_execution_queue`; in-memory and SQLite
   built in; `rootExecutionQueueContract` in `@agboss/core/testing/contracts`) holds the roots `app.enqueue` accepted. It is a
   database store, never `@ClusterStorage`: an acknowledged `202 Accepted` root with no parent checkpoint is lost with a Redis that
   restarts (`RedisDurabilityOptOut`, A17). The process that queued a root wakes its own root claims after the commit, whatever
   the store offers (#1865); for the others a push wake-up (`watchQueued`, `notifyWorkAvailable`) makes the claim immediate; the
   30 s sweep claims whatever a lost wake-up left. An answer is no queued root, so it has a wake-up of its own on the store that writes
   it, `PausedExecutionRepository.watchAnswered`: it names the tree, so a worker reads one record instead of sweeping, and it is sent
   for `app.enqueueResume` only (`isForWorkers`), since the caller of `app.resume` continues the tree itself. The same sweep removes an ended row once the pause records' retention (24 h by default) passed, and a keyed
   one the retention after its business key ran out (`deleteExpiredBefore`).
5. **The order of `app.enqueue` is the order of its guarantees.** Validate and claim the execution id (an erasure block on the
   tenant, owner or thread refuses it here) → check the budgets → offload inline files under `fileOwnerId = executionId` → without a
   business key, the thread → `rootQueue.enqueue` (the commit point and the deduplication) → with a key, the thread → the root's
   `queued` record, written by `(tenantId, runId)` at most once (`appendIfRunAbsent`: whoever of the ingress and a fast worker comes
   first writes it, nobody moves `running` back to `queued`) → the build stamp → wake the workers. A crash anywhere past the commit
   leaves a row a worker repairs: it creates the thread and the record itself. Two rules cover every failure (#1609): _nobody is
   answered a root whose thread does not exist_ (no cancel could reach it, another owner could take its thread id), and _a committed
   row is never withdrawn by the `enqueue` that wrote it_ (a replay may have been answered it, a worker may have claimed it).

   | What happens                               | Without a key                                                                                                                                                | With a key                                                                                                                                                                                                                                      |
   | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | The thread fails                           | before the row: refused, nothing queued, a retry queues the one root                                                                                         | after the row: refused, the row stays; a retry or a replay writes the thread and answers that row, or is refused as this one                                                                                                                    |
   | Another owner's or workflow's thread       | before the row: refused, nothing queued                                                                                                                      | after the row (the id was taken since the check): refused, the root never runs — its tree is marked cancelled, then its key released (`releaseKey`), so a retry on another thread queues a new root. A worker that meets it first does the same |
   | The save is refused by the store           | refused, files deleted                                                                                                                                       | the same                                                                                                                                                                                                                                        |
   | The save's answer is lost                  | the same row saved again: `replayed` under its own id is this root, answered as accepted                                                                     | the same                                                                                                                                                                                                                                        |
   | The answer is lost twice                   | the row is looked for by its id: there, it is this root, answered as accepted                                                                                | the same                                                                                                                                                                                                                                        |
   | It is not there, or the look fails         | refused with the unknown outcome, files kept, the tree marked cancelled: a worker that finds the row ends it before its first step, but for the window below | refused, files kept, no mark (a replay may hold the root): a retry under the key replays it or queues it                                                                                                                                        |
   | The record, the stamp or the wake-up fails | answered, logged; the worker writes the record                                                                                                               | the same                                                                                                                                                                                                                                        |
   | A worker claimed the row meanwhile         | answered; both write the record by `appendIfRunAbsent`                                                                                                       | the same                                                                                                                                                                                                                                        |
   | A replay comes meanwhile                   | cannot                                                                                                                                                       | answered the same root, its thread and its record written first when there is no record                                                                                                                                                         |
   | The tree was erased before the row         | refused: `ExecutionError.Erased`                                                                                                                             | the same                                                                                                                                                                                                                                        |
   | The tree was erased after the row          | refused; the erasure removed the row and what was written                                                                                                    | the same; a replay is refused as erased                                                                                                                                                                                                         |

   One window is left without a key: the call is refused as unknown, the save is there all the same (it landed after the look, or
   the look failed), and a worker claims the row and reads the marks before the refused call's mark is written, or that mark
   cannot be written at all (`root-queue.enqueue-unmarked`). That root begins although its call was refused, and a retry runs
   beside it; a mark written late still stops it at its next lease renewal. A caller that cannot bear a second run uses a business key.

   While a root waits, its files are kept: the orphan sweep takes a file's owner for live while its row is `Queued` or `Running`,
   whether its record was written or not, and a look that fails deletes nothing.

   The thread (`createThread` with `rootExecutionId`), the record and the build stamp each refuse a tree whose fence is erased, under
   the fence row's lock for their transaction (ADR-0037), whoever writes them: nothing of an erased root comes back. They refuse a
   tree that ended and was collected the same way (#1689). An `enqueue` that stood still past the whole horizon after its row was
   saved, while its root ran, does not call that erased: it rejects with `ExecutionError.AlreadyTerminal`, which says that the root
   was accepted, has ended and is no longer kept, and that a repeat would be a second execution (`details.wasAccepted`). When the look at
   the tree fails, or finds no mark any more, the answer is `StoreError.OutcomeUnknown`, with the same warning. A retry
   under its business key is answered the root as long as the queue keeps the row.

   The sweep that ends a tree for good asks the queue first when the tree has no record: a `Queued` or `Running` row is a live root,
   and so is one the queue could not be asked about. The queue may be in another database than the leases, so this is a look and
   then a close, not one transaction: the lease store closes the tree only while its lease is as it was looked at, so a worker that
   took the root meanwhile keeps it. What remains is a save that lands between the look and the close, for a tree whose lease was
   released longer ago than the horizon: no worker can run that root. The first one that claims the row ends it `failed`, and its
   business key stays used, since nothing says that the root never ran: `failed` on such a row does not mean that nothing ran. The same
   end meets a row whose worker died after its root was answered, if nobody claimed the row again for the whole horizon.

   An `enqueue` refused before its row is saved closes the id it claimed (`closeUnusedExecutionId`), so the id's fence row goes with
   a later sweep. One refused because the save failed does not, however it failed: a store may report a lost answer as
   a plain error, and that root may be there. Its fence row stays.

6. **The payload is sealed for exactly its row.** `{ input, contexts }` (the contexts carry the absolute deadline and the mesh
   data; more top-level keys are kept, for `traceparent` of #1611) is sealed under `piiSecret`, its AAD the JSON array
   `[tenantId, executionId, ownerId, threadId, workflow, start]`: a row moved to another owner, thread or workflow does not open. With
   keys configured a plain payload is refused; an unreadable one is never guessed: it stays queued for an instance that can open
   it (*The pause*, below).
7. **A business key deduplicates retries.** `idempotencyKey` and `idempotencyTtl` (default 24 h, or `Ttl.Forever`) on `app.enqueue`
   use `@DatabaseStorage({ idempotencySecret })` (#825): per `(tenantId, key)`, the fingerprint of `(workflow, start, input)`; the same
   input answers the first root's ids with `deduplicated: true`, another is `IdempotencyError.KeyConflict`, a replay by another owner,
   or on another named thread, is a `KeyConflict` that tells nothing. **A replay answers the root's status as it is now**
   (`EnqueuedExecution.status` is an `ExecutionRecordStatus`): a retry that arrives after the root was cancelled gets `cancelled`, never a
   resurrected run, and after the root ran, `running` or `answered`. A replay writes no record, reopens no `queued` one and deletes the
   files it offloaded again. A cancelled keyed row stays, without its payload, until its key expires.
   **A cancel or a stop of queued roots looks at the rows, not only at the records** (#1609), and counts a root only when it ended it
   or left a mark that ends it:

   | What the cancel finds                                                                                                                                       | What it does                                                                                                 | Its answer                            |
   | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
   | A `Queued` row                                                                                                                                              | writes its record when it has none, withdraws the row, ends the record from `queued`                         | done                                  |
   | A `Queued` row, and the record is `running` by then: a stalled claimer moved it first, or a resend of the save brought the row back and a worker claimed it | withdraws the row, writes the cancel mark; the worker reads it before the first step, or at its next renewal | done                                  |
   | The same, and the root ran to its end                                                                                                                       | nothing is left to cancel                                                                                    | not done                              |
   | A `Running` row, its record `queued` or not written                                                                                                         | writes the mark: whichever worker begins the root reads it before the first step                             | done                                  |
   | No thread, but an open row of the caller's (its `enqueue` was refused, or died, before the thread)                                                          | writes the thread, then as above                                                                             | done                                  |
   | A crash of the canceller, or a store that refuses it, before the withdrawal                                                                                 | the row waits as it was                                                                                      | none, or the error; asked again: done |
   | The same, after the withdrawal and before the record's end                                                                                                  | a `queued` record with no row: a repeated cancel, or an erasure, ends it                                     | none, or the error; asked again: done |
   | A crash after the mark                                                                                                                                      | the worker ends the root                                                                                     | none; asked again: done               |

   A root is queued before its thread is there, so a thread id alone names nobody's roots: two owners' or two workflows' may wait on
   one. A cancel reaches the rows of its own workflow and owner only, by the store's statement. With no thread yet, the caller's own
   row is what lets it in: the thread is written, then the access is checked again, on whoever's thread is there by then. Every
   refusal on that path is `ExecutionError.UnknownThread`, the one of an id nobody uses. An application of several workflows
   routes such a call to the workflow that has the caller's row.

8. **Children first.** A worker claims queued children (`depth >= 2`) before queued roots, and a root only while it has a free step
   slot and no child waits that it may claim: a parent that waits for `AnyWorker` children never deadlocks behind queued roots (#332, #333).
   The question is the child claim's own (`hasClaimable`: build, placement, `excludeInstanceId`, cap), and an `IsolatedWorker` child counts only
   where its process is started. Asked of any queued child, one that no live instance could claim stopped the roots of every tenant
   without a limit (#1609).
9. **A root is claimed once, and a crash between the claim and the start loses nothing.** A worker claims the row, takes the tree
   lease at token 1 (no false `Takeover` row), opens the payload under it (#1895), moves the record `queued -> running` with a compare-and-set under the lease, emits
   `onExecutionStart` and runs the first pass. A lost lease puts the row back (`requeueIfClaimed`); the sweep requeues a `Running` row
   whose record is still `queued` and whose claim is older than a lease, and ends a row whose record is over or at rest
   (`completeIfClaimed`). A root has *begun* once its tree has a checkpoint: a step runs only after the checkpoint before it is saved
   (`durability: "sync"`). Before that the queue owns the root, whatever its record says; after it the recovery sweep owns the tree
   (#1609). A slow store therefore never fails a root that ran no step:

   | A worker stops, or a store call is given up on | What is left | Who goes on |
   | --- | --- | --- |
   | after the claim, before the record's move | row `Running`, record `queued` or none | the sweep requeues the row once the claim is older than a lease |
   | the move to `running` is given up on, not applied | record `queued` | the worker puts the row back after a pause (below) |
   | the move is given up on, applied (or applied later) | record `running`, no checkpoint | the worker puts the row back after the pause; the next claimer takes the lease, sees no checkpoint and begins the root |
   | after the move, before the first checkpoint | the same, row `Running` | the recovery sweep takes the free lease and puts the row back; it no longer fails the root as having nothing to continue |
   | the first checkpoint is given up on, applied | record `running`, a checkpoint | the recovery sweep continues the tree |

   **The pause.** A row put back at once is the longest-waiting one: the next claim would take it again, and the roots behind it
   would wait. So the worker keeps the claim, without a step slot, for 1 s after the first try, doubled at each further one up to
   16 s, and claims the other roots meanwhile; past 100 roots held back it claims none until one goes back. A root is never
   dropped or failed for this: its record stays, each try is a warning (`root-queue.unstarted`, with the number of the try) and
   `agboss.instance.roots.held_back` counts the roots held back now. A cancel meanwhile is written on the tree and read at the
   next try, by a strict read: a mark that cannot be read is unknown, never "not cancelled".

   A root this instance cannot run, because it cannot open the payload or does not have the workflow, is not held back: its row goes back to the
   queue at once, so it takes no place of its tenant's cap while it waits, and this instance's claims skip it (`refused`, #1609) for a pause that
   doubles from 1 s to 4 min, told once (`root-queue.refused`). No skip is for good, for the cause may pass. The claims skip the later roots of
   its thread too, but that is no guarantee of order: one may be claimed before the first refusal, or while the refused root is tried again. The
   row says nothing of it: any instance that can run the root claims it. One instance's refusal ends no root, for the instance may be the one that is
   configured wrong: a root nobody can run stays queued until it is cancelled. A root whose tree's lease is another's goes back in the same way and
   is skipped for 1 s, 2 s, then 4 s at a time, or until that lease is released in this process: the row must be there for whoever can take the
   lease (#1996). One wait serves all the skipped roots.

   **`onExecutionStart` is told at least once.** It is told after the record's move and before the first checkpoint, so a root
   begun again tells it again under the same `executionId`: whoever counts executions deduplicates by it.

   **What a root spends before its first checkpoint is kept.** Only a memory compaction that is due runs there, and it is a model
   call. Each payment is written to the budgets' ledger first and then, under the tree's lease, to the root's `running` record: the
   whole amount so far, by a compare-and-set, so a repeated write counts nothing twice. The record is therefore told before the
   row can go back, whoever puts it back — this worker, or the sweep after the worker died. The next try starts from the
   record's amount (`memory:earlier-tries` in its costs) and does not write it to the ledger again: the budgets of the run, the
   tenant and the application count every payment once. A stored summary is read by the next try, never paid for again.

   *What remains.* A summary whose own write was not stored is made, and paid for, again; both payments are counted. The ledger, the
   record and the queue row are three writes, not one: a worker that dies between the provider's answer and the ledger's write
   leaves a payment nobody counted, and one that dies between the ledger and the record leaves it in the budgets only. An amount
   that a live worker could not write is a warning with the amount (`root-queue.spend-not-recorded`).

   **A record left `queued`.** Whoever withdraws a row (a cancel, a stop, an erasure) ends the record after it. When it died in
   between, the sweep of a root worker ends the record (`cancelled`, or `failed` when the row says so): a `queued` record with no
   open row, found so by two looks in a row, 100 records a look.

   The root is begun only by the holder of its tree's lease, so a row put back never starts it twice. An error that is an answer (a
   refused budget, a store that says no) still ends the root failed.
10. **The build gate.** The row carries the enqueuing build (`buildId`, `snapshotHash`, `buildSequence`); a worker claims it only if its
    own build may start the workflow and start (R11, ADR-0043), so an older or incompatible build never takes a root it cannot run.
11. **GDPR.** `ROOT_EXECUTION_QUEUE_DATA_MAP`: a keyed row's payload is tombstoned (`erased = 1`) and kept until its key expires, so a
    replay is refused as erased; the row of a schedule's slot is kept the same way until the sweep of the ended rows, with its tenant, ids
    and slot key but no payload, owner or thread, so the slot is not fired again; any other row is deleted. Phase 1 of an erasure withdraws the queued roots of the scope, ends their
    records as cancelled and refuses a new `enqueue` of the scope from the first moment.
12. **A2A.** On an `Ingress` instance `a2aHttpListener` queues each task under `withReservedExecutionId(task.taskId)` and a follow-up
    with `app.enqueueResume`; a worker's projection moves the task. A skill with `A2AReply.Message` needs a run made where it is
    answered, so the listener of an `Ingress` instance is not created for it (`ConfigError.Option`, `[a2a.message-skill-on-ingress]`).
    The task's id is kept before its root's row is saved, so an id that is kept is no proof of a queued root (#1609):

    | The accept stops | A resend of the message | The task without a resend |
    | --- | --- | --- |
    | before the id is kept | queues the root | `Failed` (`a2a.start-lost`) after the start timeout |
    | after the id, before the row | queues the root under the same id: the queue saves a root once by its id, whoever is first | the same |
    | after the row, before the record | finds the row, writes the record | waits as queued; a worker writes the record |
    | after the record | changes nothing | waits as queued |

    A task that is answered as over (canceled, start lost, refused) has its tree's cancel mark first: a root queued under its id by an
    accept that thaws later ends before its first step. A refused accept deletes the root's files only once the root cannot run.
13. **Observability and the CLI.** `agboss.cluster.roots.queued` and `agboss.cluster.roots.oldest_queued.age` (cluster gauges: aggregate
    with `max`); `agboss run --enqueue` and `agboss dev --role <all|ingress|api|worker>`.

14. **Fairness between tenants (#1616).** The claims of both durable queues are start-time fair queueing, by itself at each *level*: the root
    queue is one, and each depth of the child queue is one, since a claim always serves the deepest level it may. A level keeps its own system
    virtual time `V`, and of each tenant a virtual time. A tenant's claim starts at `max(virtualTime, V)`, the least start goes first and the
    longest waiting row on a tie; it costs the tenant `1 000 000 / weight`, and moves `V` to `max(start, V + 1 000 000 / W)`, `W` the weights of the
    tenants with a row waiting at the level. No clock is read.
    - *Why a level has all three to itself.* With one `V` for both queues, one child claim of a third tenant between two root claims lifted it past the
      tenant just charged for a root: that one was level again, its rows older, and its 200 roots all went before another's 5. The same happened
      between two depths. A `V` for each level with one virtual time per tenant is no way out: a tenant with many children would be shut out of the
      root queue. A tenant with rows at several levels has a share at each; `maxConcurrentPerTenant` bounds the sum.
    - *Why `V` moves by `W`.* With `V` the start of the last claim, one new tenant before each claim held it still: a tenant with 50 queued rows got
      1 of 300 claims, at weight 1000 too, and no state of a tenant that came once was ever behind `V` and pruned. Now it gets 23 of 300.
    - *The bound*, with its conditions: for the claims of one level, among tenants with room under their cap, the sum of `w / W` over the claims
      a tenant of weight `w` waits stays within `N + 1` and two claims' shares, `N` the tenants whose rows were older when it began to wait. `W` may change
      at every claim. Claims of other levels are not counted and change nothing the proof reads: `V`, `W`, the virtual times and the order are the
      level's own. Proof, all of it at one level: until `V` reaches the tenant's virtual time, `V` moves by at least `1 000 000 / W` a claim and has at most
      `1 000 000 / w` to go. From then on only older rows go before it, each by a claim that starts at `V`; let `c` of an older tenant of weight `u` be
      `min(0, u (V - virtualTime) / 1 000 000)`, 0 at first and never below -1. A claim lowers the sum of the `c` by 1 and raises it by at most the older
      tenants' share of `W`, at most `1 - w / W`; so after `N` in the sum of `w / W` none of them is level with `V`, and the tenant is served.
    - *Not for `IsolatedWorker` children.* Their processes are started in the tenants' turns and then claim by id, in the order they come up. With four
      started at once a tenant was due up to 3.6 claims' shares more than the bound before its process started, and 7.9 before it claimed.
    - *What it does not promise.* `ceil(W / w)` and a constant is false: a new tenant of weight 1000 behind 200 older tenants of one row each is
      served 201st, though `W / w` is 1.2. In 3 000 random histories the wait passed `ceil(W / w)` by up to 14 claims under round-robin and 168 by weight.
    - *Rounding.* The step of `V` is rounded to the nearest whole number, at least 1. Rounded up, it would overtake a tenant of weight 1000 at its own charge
      (999.0 to 1000), and one of weight 1 beside it would wait for a thousand of its older rows. For `W` up to 10 000 the rounding is within half a percent;
      near `W = 700 000` a wait can be half as long again as the bound.
    - *`W` in the core's SQLite queues* is exact below 128 waiting tenants of a level, and counted anew once in `tenants / 64` claims above. When many
      tenants leave at once `V` moves too slowly until the next count, so a tenant can wait longer than the bound by at most the tenants last counted
      divided by 64, once: 157 claims, not 3, after 10 000 tenants left together. When many come at once one claim moves `V` too far.
    - *Large numbers.* `V` would pass 2^53, where a double is no longer exact, after nine billion claims of a level with one tenant alone: 104 days at
      1 000 a second. A claim that finds `V` at 2^52 or above first takes it off the level's virtual times and sets it to 0. What is behind `V` starts at
      `V` before and after, so the order, the charges and the proof stay as they are.
    - *The end of a level.* The retention of the root queue deletes a level nobody claimed from since its cutoff and nothing waits at, its tenants with it:
      no one is owed a turn there, and all start level again. A claim given back after that returns nothing, which costs its tenant one turn at most.

15. **Split-backend queues (#786, #1616).** When the root queue and the child queue may be on different backends (`static store = { backend }`,
    fail-closed when either omits it; for example PostgreSQL for roots/records and Redis for children):
    - *Wake demand (`#786`).* `clusterDemandOf` pages `ChildExecutionQueueRepository.listDemandByRoot` (stable `(tenantId, rootExecutionId)` cursor, no `KEYS`/`SCAN`,
      defaults `childDemandPageSize = 200` within `1..1_000`, `childDemandMaxRoots = 2_000`, `childDemandMaxRunningIdsPerPage = 1_000`), omitting queued children
      wake-refused for `query` and listing `runningExecutionIds` (a queue that sees leases omits live non-mirrored ones; one that does not returns all, capped per page
      with `isTruncated: true`). It evaluates database-owned eligibility via `ExecutionRecordRepository.filterChildDemandRoots` (checking erasure, freeze/ending fences,
      and `query.workflows` for `acceptsQueuedChildren`, plus build-scoped `agboss_wake_refusals` for `isRunning` without regard to the root's lease — a `root` refusal hides running children, never queued ones), then checks `runningExecutionIds` of `isRunning` roots
      via `executionLeases.filterLiveLeases` (and `filterRetiredLeases` in one batched read for non-live children so retired leases never count as dead work)
      in batches of `childDemandPageSize`. Missing `filterChildDemandRoots` or `filterLiveLeases` fails closed with
      `StoreError.DeploymentUnsupported`. If a page limit or `maxRunningIds` is hit, `ClusterWakeDemand.isTruncated` is `true`, `totalWakeDemand = Math.max(1, sum)`
      (fail-closed so an autoscaler never scales to zero over unseen work), and `metrics.wake-demand-truncated` is warned once while truncated.
    - *Tenant cap (`#1616`).* `maxConcurrentPerTenant` is a **concurrency/fairness throttle**, **not a hard cost ceiling** — even on a single database,
      resumed roots and parents resuming from children can transiently exceed it. Hard cost limits belong exclusively to `@Budget` / `CostLedgerRepository`.
      Under split backends, each queue exposes `activeCountsByTenant(options?)` (non-zero active non-waiting counts in that queue; when `options.areLeasesElsewhere` is
      `true`, running rows with no local lease row count until they end; no `KEYS`/`SCAN`). Before claiming or calling `hasQueuedUnderCap` /
      `findQueuedIsolatedWorkerChildren`, core reads the other backend's counts and passes them as `QueueClaimFairness.externalActiveByTenant`, which the store adds to
      its local atomic count. Missing `activeCountsByTenant` on either queue when `maxConcurrentPerTenant` or `TenantLeastInFlight` is active fails closed at startup
      with `StoreError.DeploymentUnsupported`. Simultaneous claims on two backends may momentarily pass the cap by the number of racing claimers and self-correct on the next claim.
    - *Active tenants gauge.* `root-queue-gauges.ts` unions paged `listActiveTenants` sets (`pageSize = 500`, `maxTenants = 10_000`, sorted by `tenantId`,
      no `KEYS`/`SCAN`) and observes only the integer cardinality (never logging or labeling tenant IDs). On truncation it warns `metrics.active-tenants-truncated`
      once and observes `Math.max(union.size, rootCount ?? 0, childCount ?? 0)`.
    - *Same backend.* Stores declaring one backend keep the exact single-backend paths with zero extra queries (unless `countDemand` is absent and `listDemandByRoot` is implemented).

## Consequences

- Satellite stores implement `RootExecutionQueueRepository` and `ExecutionRecordRepository.appendIfRunAbsent` and pass the contract suites
  (#1628); `createThread` with `NewThread.rootExecutionId`, `appendIfRunAbsent` and `BuildStore.stampExecution` refuse an erased tree
  (`ExecutionError.Erased`), as `RootExecutionQueueRepository.enqueue` does: first in the transaction, the fence row seeded when
  absent, locked by its key alone (`FOR SHARE` in SQL at READ COMMITTED; an upsert that changes a field of the fence document every
  time on MongoDB), then its `erased_at` tested; a locking read that returns no row is an error. A root saved again under its own id
  is `replayed` with its row. `findOpenByThread` takes a
  `QueuedRootsOfThread` — the tenant, the thread, the workflow and the owner (`undefined`: the rows of no owner; `anyOwner`: an
  audited operator) —, compares all of it in its own statement and reads the `Queued` and `Running` rows; a cancel of a thread
  withdraws each root it finds by its id (`withdrawQueuedByExecutionId`), and there is no withdrawal of a whole thread; `releaseKey`
  takes the business key from a root.
- The SQLite step to stamp 109 adds the queue to files stamped 107 and 108 (`root_execution_queue`, `agboss_build_instances.is_worker`, default `1`): both are
  stop-required (ADR-0044): a 0.1.3 instance does not know the queue, so its erasure would leave the queued roots.
- A deployment with `Ingress` fronts needs workers on the same database: an enqueued root waits otherwise, visible in the two cluster gauges.
- A root claimed by a dead worker is requeued after the lease and the next sweep (up to about 60 s).
- Without `queueFairness` and a `tenantContext` a claim takes the longest-waiting root.
- A `@Schedule` tells its missed slots in the log after the decision is in the store (#1615): an instance that dies between the two loses
  that count, never a fire.

## Rejected

- _Withdrawing the row when the thread or the record fails_ (#1609): a replay may have been answered it, and a withdrawal whose own
  answer is lost says neither that the root is gone nor that it runs.
- _The thread before the row for a keyed call too_: every replay, conflict and refusal as erased would leave an empty thread that
  names the owner.
- _A tie of two starts given to the tenant whose last turn is the longest ago_ (#1616): the bound would be `ceil(W / w) + N + 1`, but beside a stream of
  newcomers a tenant of weight 1000 falls from 150 of 300 claims to 24.
- _The queue in `@ClusterStorage`_: a restart of the cluster store would lose acknowledged roots.
- _`Ingress` takes a short lease to run `cancel` or `unpause` itself_: it would run an undo or a step in a process that has no CPU outside a
  request.
- _A deterministic turn id for the queued record_: uniqueness by `(tenantId, runId)` in one atomic write is what makes the ingress and the
  worker safe against each other; an id would need the same check.
- _A replay of a cancelled keyed root treated as a new root, or refused with an error_: the first resurrects a cancelled run on a
  network retry; the second makes every retry middleware special-case it. The replay says what the root is.
