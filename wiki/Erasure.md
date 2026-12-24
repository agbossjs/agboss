# Erasure

Erasing a person's data by key, behind the cancel fence, and what is reported (#1471,
[ADR-0037](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row)). A request for erasure names a
person, not a company: one owner of a tenant, sometimes one conversation, sometimes the whole tenant.

## What an operator runs

| Command | What it does |
| --- | --- |
| `agboss erase tenant --tenant <id> --dry-run` | what the selector reaches; no job, no block |
| `agboss erase owner --tenant <id> --owner <id> --confirm owner:<tenant>/<id>` | erases the threads that owner holds and everything under them |
| `agboss erase thread --tenant <id> --thread <id> --confirm thread:<tenant>/<id>` | erases one thread |
| `agboss erase actor --tenant <id> --actor <id> --confirm actor:<tenant>/<id>` | anonymises one actor: its id is replaced by a pseudonym, nothing is deleted |
| `agboss erase status <jobId>` | where a request is: the final report, or its progress |
| `agboss erase cancel <jobId> --yes` | calls off a request still in phase 1 |

`--provenance-manifest-out <file.jsonl>` on `tenant`, `owner` and `thread` streams every execution tree and thread the
request reaches, before anything is erased; `agboss eval find-provenance (--execution <ids> | --thread <ids> |
--tenant <id> | --from-file <manifest.jsonl>)` then finds the eval cases and drafts in the project's tracked files
that name them (file, line and id; never a line's text).

An erasure needs `--dry-run` or its selector confirmed (`--confirm <selector>`, or `--yes`): nothing is asked of a
pipe (`usage.confirmation-required`, exit 2). `app.eraseData(selection, options)`, `app.erasureStatus(jobId)` and
`app.cancelErasure(jobId)` are the same operations in code. Every `agboss erase` command also
takes [`--remote <url>`](CLI): the erasure runs in the running instance, with a token that has the `erase` capability.

## The two phases

1. **Block, cancel, drain.** The request is a durable job (`agboss_erasure_jobs`) and holds a block that refuses
   every new start, resume, A2A and MCP request for its keys. Every live tree of the scope gets the cancel mark and
   its undo drains within `undoDrainTimeout` (default 30 s). An undo that does not drain fails the request closed
   (`erase.blocked-by-undo`, exit 4: the block stays, nothing was erased); `--abandon-undo` goes on and reports
   the trees whose undo was left. An execution at rest, paused for an answer or parked by `app.pause`, is ended by the request
   itself, its undo run right away (#1863), without waiting for the recovery sweep. An undo that takes longer than a second goes
   on while the other trees are cancelled. An instance that does not have the execution's workflow (another application on the
   same database, or this one after a deploy that removed the workflow) knows none of its undos and leaves it as it is: its undo
   blocks the request until an instance with that workflow finishes it, and `--abandon-undo` gives it up by name.
   A tree that cannot be cancelled or read keeps no other from its turn, and is tried again
   every second until `undoDrainTimeout`; only then the request fails by name (`erasure.trees-failed` with its `jobId` and the
   `executionIds`; `erase.trees-failed`, exit 4). Nothing of the selector is erased then, for a store erases by the selector
   and not by tree; the block stays, the same request can be made again at once (the recovery sweep does so too), and
   `--abandon-undo` erases those trees with their undo unknown.
   The instance that runs the request renews its hold on it all the while, and stops when it was taken over or called off.
   The recovery sweep never waits for an undo to drain. It gives the end of a tree at rest a second, one tree after another, so many
   slow undos in one request hold the sweep's other work for as many seconds, once.
   It looks again and again, and goes past an undo with `abandonUndo` only once the request's
   own `undoDrainTimeout` has passed over its looks. That time starts anew
   when a live tree could be told to stop only by a later look, after an instance died in this phase, or when nobody looked
   for ten minutes.
   `--abandon-undo` given to a request that is open already is kept with it, whichever instance runs it next, also when the
   call is made on an `Ingress` instance; while another instance runs the request the call fails instead
   (`erasure.abandon-not-kept`, `erase.running`). A later call without it does not take it back.
   A start that was refused (an exhausted budget) or lost before it had a thread left a claimed id and nothing else: it
   is erased like any other tree, and `trees.cancelled` does not count it: that number is the trees that had begun and
   were not erased before, whether they still ran or were over.
2. **`erased_at`, then the data maps.** Each tree's fence row gets the irreversible `erased_at`: from then on no
   instance writes anything for the tree (`ExecutionError.Erased`). The store looks at the mark inside the write itself,
   in one transaction with it: a slow start, or an instance that stalled and goes on after the report, leaves no thread,
   record, summary, checkpoint, pause, paused run or A2A message behind, also when a new request opened the thread again.
   A tree that cannot be marked fails the request
   (`erasure.trees-failed`) once the others are marked, before any store erases; `--abandon-undo` does not go past it, and
   `agboss erase status <jobId>` names it in `unfinishedUndo`. On a cluster lease store (#1601) the cluster is erased
   next, whatever the database answered: it drops the pause reason it cached and keeps it out for good, and a cluster
   that fails fails the phase, which runs again. Then every store executes its data map: rows
   deleted by their indexed key; fenced effects and outbound calls keep their key and mark and lose their payload, so
   a replayed business key is never charged twice (`EffectErasedError`, `idempotency.erased`). The lease store's
   marks are refused the same way (#1604): a pause (its free-text reason), a cancel, a stop, an unpause, the
   framework's hold raised, latched or cleared, a directive cleared — each of which can carry a person's data, the
   reason or the history row's actor — answer `ExecutionError.Erased` once the tree is erased, writing nothing and
   pushing nothing to a cluster, so an operator's command that raced the erasure never puts a reason back; an
   operator's directive was refused already (`app.steer`, #1529). `markErased` is the one write an erased row takes:
   in that write it clears the pause's reason, the pending directive and the framework's hold (its reason, build and
   instants; its epoch and the fence stay, they only rise), so an erased tree is held by nobody — `app.listHeld`, the
   held gauge and the readiness report's `held-executions` no longer count it, and a cluster drops the hold it cached.
   An erasure whose phase 1 finds a tree another erasure marked erased since its page was read, at either write of its cancel,
   skips it and goes on.

A **file** is kept by its tenant and execution, in a store of its own, so its save looks after itself (#1689): once it
landed, the framework reads whether its tree was erased or collected meanwhile, removes the file again and throws
`ExecutionError.Erased`. Two saves are out of its reach, and may be there beside a `completed` report of an owner or a thread
for a while: one whose process died between the write and that read, and one a bucket applied after its client gave up. The
orphan sweep removes such a file at its first look 30 minutes after it was saved, while an application runs; a tenant's
erasure takes it at once.

A crash is finished by the recovery sweep on any instance, and a retry returns the same single report. After a
request completes, a repeated `eraseData` for the same selector opens a new job (a re-registered person can be
erased again); an owner nobody knows is a report of zeros.

## Calling a request off

While a request is in phase 1 (`blocked`), `app.cancelErasure(jobId)` / `agboss erase cancel <jobId>` atomically
marks it `cancelled` and releases its block; the trees it already cancelled stay cancelled. Phase 2 (`erasing`) and a
completed request are refused (`erasure.cannot-cancel`, exit 4): `erased_at` cannot be undone. An unknown id is
`erasure.unknown-job` (exit 3).

## The report

What was erased, tombstoned and cleared by store; what was kept and why (cost-ledger amounts, lease rows with opaque
ids and marks); the trees no key reaches (`trees.notSelected`: only a tenant erasure reaches them); the unfinished
undos; and what is out of reach — the tracing backend, logs, backups, in-flight object-storage uploads and the eval
cases in git (counted, at most 100 ids sampled). An owner's erasure says that identities recorded as actors in other
owners' executions are not selected by an owner: an actor has a selector of its own.

## Who answered: `ApprovalRecord.by`

A decision names no person: for a delegate pause `by` is `"an approver"` (the thread's owner for an owner's pause, the
channel's name for a decision a channel made at once). The actor's id lives only in the pause's own records.

## Anonymising an actor

An actor is who answered a pause, who was assigned to it, who gave a command: a name the application gave, not an
owner. An owner's erasure does not select it (the report says so); `app.eraseData({ tenantId, actorId })` /
`agboss erase actor` replaces the identity instead of deleting anything, and blocks no start.

**This is keyed pseudonymisation (GDPR Art. 4(5)), not anonymisation in the strict sense** (the API names keep
`anonymise*`: `anonymiseOrgId`, `anonymisationSecret`, `StoreReport.anonymised`). While an instance holds the
`anonymisationSecret` / `piiSecret`, a low-entropy id such as a staff number can be checked by brute force against a
pseudonym; the replacement becomes irreversible only once the key is rotated out and destroyed. Use a dedicated
`anonymisationSecret` and high-entropy opaque actor ids. The report's notices and the CLI's output say so.

- **What is replaced.** `actor.id` and the assignees' ids, in the six stores that name an actor: a pause (its
  assignees, its trail, its answer), a paused run's pending pauses, a mailbox's notices and recipient, the pause-answer
  log, the thread status history's `actor`, and the kept executions' `pauses[]` and `children[].pauses[]`. Never a
  payload: a decision, a tool's arguments or a reason that happens to equal the id stays as it is. The decisions, their
  times, every other actor and every other tenant are as they were. The organisation (`PauseActor.orgId`) stays unless
  `anonymiseOrgId: true` (`--anonymise-org-id`).
- **The pseudonym.** One per actor and tenant, deterministic and one-way: `"anon:" + HMAC(key, ["actor-pseudonym",
  tenantId, actorId])` (32 hex), the lookup hash `HMAC(key, ["actor-lookup", tenantId, actorId])` and an organisation's
  `"anon-org:" + HMAC(key, ["actor-org", tenantId, orgId])` each over a JSON array, so a colon in an id never
  collides and one person's pseudonyms of two tenants cannot be linked. The key is
  `@DatabaseStorage({ anonymisationSecret })` when the storage names one (never rotated), else derived from `piiSecret`
  (a `previousPiiSecret` is probed too, so a pseudonym once given is reused). With neither the request fails closed
  (`erasure.no-anonymisation-key`, `erase.no-anonymisation-key` exit 3).
- **No raw id comes back.** The request records `{ tenantId, lookupHash, pseudonym, anonymiseOrgId, keyChecks }` in
  `agboss_actor_rewrites` in the transaction that opens its job, once under the lookup hash of every key the instance
  holds (the current root's and the previous one's), so an instance still on the old key during a rotation reads it
  too; every write to an actor-bearing store reads it, so an execution that finishes while the request runs cannot
  write the id back. A tenant that has a rewrite and an instance with no key refuses the write
  (`erasure.actor-key-missing`, `500` on the control plane).
- **A lost key fails closed.** Each rewrite carries the key checks (an HMAC of a constant) of the keys it was written
  under. A tenant that has a rewrite none of the instance's keys can read (the old `piiSecret` was retired without
  `previousPiiSecret`, or `anonymisationSecret` was named instead of `piiSecret`) refuses its writes and any new actor
  request (`erasure.actor-key-mismatch`, `500` on the control plane without `mayHaveRun` when raised before a write): a second pseudonym or a raw id would follow. Keep the old key as
  `previousPiiSecret` (or restore it) until no rewrite depends on it.
- **The index.** `agboss_actor_index (tenant_id, actor_id, store, ref)` says which rows name which actor, so the request
  reads one actor's rows by an index and never scans a table. A store writes it in the transaction that writes the row;
  an `AFTER DELETE` trigger drops what a deleted row indexed (a retention sweep, an owner's or a thread's erasure); a
  tenant's erasure deletes it and the rewrites. In memory the rows are scanned.
- **The job.** An actor job starts in phase 2 (nothing to block or drain). It keeps the lookup hash and, for as long as
  it runs, the actor's id sealed (AES-256-GCM under the job, `PiiKeyPurpose.ErasureJobSeal`) so any instance can finish
  it after a crash; the sealed id is wiped in the transaction that completes the job, or ends it (a tenant's erasure ends
  the tenant's unfinished actor jobs in its own transaction). Before any erasure completes, every SQLite file of its
  stores is checkpointed and its write-ahead log truncated; a log a reader holds ends the request as
  `completed-with-residue` (`agboss erase` exit 4, `erase.completed-with-residue`), never as plain `completed`.
  The text can stay in that log until a later try empties it: every instance tries at each retention sweep and when it
  opens the file; only a reader that never ends its read keeps it there. A repeated request under a
  rotated key finds the unfinished job by either key's hash. After the file is checkpointed no byte of it holds the
  id (SQLite runs with `secure_delete`).
- **Open pauses.** An actor that is the one assignee of an open pause could never be asked again: the request is refused
  before anything changes (`erasure.blocked-by-open-pauses`; `erase.blocked-by-open-pauses`, exit 4), the error's
  `pauseIds` naming them for `app.reassignPause`, unless `reassignOpenPausesTo` (`--reassign-open-pauses-to`) moves them
  first. A pause opened for the actor after the request began names the pseudonym and cannot be answered by the person.
- **Not done.** The free text an actor wrote stays; so does the audit trail of an approval: a project that must
  keep or drop it decides, the report says what each action did.

## How it is proved

[Guarantees](Guarantees) P9 says an erased subject leaves no payload behind. `storeConformance({ …, erasure })` (#1472) runs
`erasure (<name>)` over the stores of a set on one backing store, given as `{ name, reset?, world(context) → { stores, rawRows() } }` — a store
package gives its own `rawRows()` (every row of every table, collection or key family, read from the backend, never through a store)
and the stores it has. The contract plants a canary in every payload and identity field of every record, for two tenants, two owners each and
two actors per tenant, erases one scope and reads the rows: the subject's canary is nowhere, every other canary is where it was, the tombstoned
stores keep their keys. A collection a request cannot select (`notSelected` in the report) may keep a canary of a scope — but never a collection
that holds an actor's identity. The fault cases freeze a writer inside each payload-writing store (the lease store's pause, cancel, stop and hold with their history rows too, #1604), finish an erasure another instance
began, refuse a start meanwhile, ask twice and refuse an actor who is the one assignee of an open pause. A column the data map calls
personal that no canary reaches fails by name, so a store that gains a field has to give it a case.

A second case reads the same rows before and after an erasure and an actor's anonymisation and fails on any collection or
column that no store's data map declares, so a backend with no column catalog (MongoDB, Redis) is held to its map on the
documents the stores really wrote, an empty database included. `dataMapContract` takes `{ schema }` (SQLite, PostgreSQL: tables and
columns proved 1 to 1 from the catalog) or `{ collections }` (MongoDB: the collection names proved 1 to 1; the fields are the erasure case's).
A world's `rawRows()` leaves out the backend's own bookkeeping (the schema version, a test's scratch collection). A cluster lease store
(#1596) is the one store over two backends: its fence rows are the database's, so its world's `rawRows()` reads both, and the
contract declares the database store's data map (`ClusterExecutionLeaseRepository.databaseDataMap()`) beside the cluster store's
own ([Your own store](Your-own-store#a-cluster-lease-store-two-backends-1596)). Its `rawRows()` reads the cluster too (#1601): the
core's target turns `InMemoryCluster.keptRows()` into rows, so a coordinator whose `markErased` leaves the pushed reason behind fails the
scope cases by name (`leases.pauseReason of t-a/o-1 @ cluster_lease_marks.pause_reason`).

The cases that need the application's layer run over the same stores: the `OrderedCheckpointSaver` a loop writes through when the
host's clock steps back (its out-of-order sentinel must carry the run's tenant and be erased with it), an undo that has not drained
(the request fails closed with nothing erased and its block kept; `abandonUndo` goes on and names the tree; a request asked again
after the undo drained completes by itself), and the cancel mark a lease take reads (#1238: a read that fails is an error at a take,
none for a sweep's look). A set's local-disk file store is read from its folder, a file's bytes and its metadata as rows. The in-memory
stores have no raw-row reader: their state is private (the record store is an in-memory SQLite database), so `erasure (in-memory)` is
not offered; the SQLite file is the proof for the core.

## The execution stream (#1613)

`ExecutionStreamRepository` keeps one timeline of events per execution tree. Its two collections, `execution_stream_heads` and `execution_stream_events`, are deleted by tenant, owner, thread and root; the event is masked before it is kept and carries no actor, so an actor's anonymisation never rewrites a stream row. Every write and every read looks at the tree's `erased_at` inside its own step and fails with `ExecutionError.Erased`, so a writer frozen across an erasure leaves nothing in the raw rows.

`ScheduleRepository` (#1615) keeps three collections. A row of `agboss_schedule_fires` goes with the tree it started. A row of `agboss_schedules` belongs to a tenant, so only a tenant's erasure reaches it: the operator's pause reason is cleared, and the schedule is paused for good with `erased_at` set. A slot that a schedule had reserved for the tenant before it moved to another one goes too. It cannot be resumed, and a deployment that declares a schedule for the same tenant is refused; an erasure of an owner or a thread names the collection in `notSelected`.

**The tenant's id stays** in `agboss_schedule_erased_tenants (tenant_id, erased_at)` after a tenant's erasure, as it does in the request's own row (`agboss_erasure_jobs`) and in the fence rows of its trees (`agboss_tree_fences.erased_at`): the id and an instant, nothing a person wrote. The code of the application still names the tenant in `@Schedule({ tenant })`, so without the mark the next deployment would start the tenant's schedules again and write new data for a tenant that was erased. The mark is the schedules' own because the declaration checks it in the transaction that writes the row, and the leases, which hold the other two, may be in another database. `readmitTenant(tenantId)` of the store deletes it when the tenant begins anew.
