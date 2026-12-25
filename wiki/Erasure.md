# Erasure

Erasing a person's data by key, behind the cancel fence, and what is reported (#1471,
[ADR-0037](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row)). A request for erasure names a
person, not a company: one owner of a tenant, sometimes one conversation, sometimes the whole tenant.

## What an operator runs

| Command                                                                          | What it does                                                                |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `agboss erase tenant --tenant <id> --dry-run`                                    | what the selector reaches; no job, no block                                 |
| `agboss erase owner --tenant <id> --owner <id> --confirm owner:<tenant>/<id>`    | erases the threads that owner holds and everything under them               |
| `agboss erase thread --tenant <id> --thread <id> --confirm thread:<tenant>/<id>` | erases one thread                                                           |
| `agboss erase actor --tenant <id> --actor <id> --confirm actor:<tenant>/<id>`    | anonymises one actor: its id is replaced by a pseudonym, nothing is deleted |
| `agboss erase status <jobId>`                                                    | where a request is: the final report, or its progress                       |
| `agboss erase cancel <jobId> --yes`                                              | calls off a request still in phase 1                                        |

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

An erasure that marked at least one tree answers no earlier than one lease (30 s) after its last mark, once for the whole request
and whatever its options: the request completes only once every lease on the erased trees is over. A holder whose tree is erased gets no renewal and no new lease, nor
does one that cannot read whether it is. The time the stores take to erase counts towards the wait. A request that reaches no tree, an
actor's and a dry run do not wait. The same erasure asked again is a new request over the same trees and waits again; `agboss erase
status <jobId>` shows the finished one at once. A call waits for it: an HTTP client's timeout has to be longer than `undoDrainTimeout` and
these 30 s together. The recovery sweep does not wait: it comes back and completes the request a minute after the trees were marked, the
lease and as much again because two instances' clocks may differ.

### Code that still runs

Once an erasure has completed, the framework refuses every write it guards: a `fenced`, `sendOnce` or `runOnce` that has not
begun, a checkpoint, any next step.

It cannot stop code that already runs. The body of an action or a tool hears of the end through `executionContext.signal`; one
that ignores the signal goes on, and an effect it makes by itself (a direct HTTP call, a write to your own store) can still
happen after the report. The same holds for a guarded call that had begun its effect before it could be refused: a request that is
on the wire is not called back.

The erasure does not wait for a body that ignores its signal. If the execution has not settled when `undoDrainTimeout` passes, the
request answers `blocked-by-undo` as for any other; ask again, or use `--abandon-undo`.

For whatever must not happen after an erasure:

- pass `executionContext.signal` to `fetch` and to your clients, and look at it before each effect of a long body;
- make the effect through `fenced`, `sendOnce` or `runOnce`, which ask before they begin.

A call that waits for the tree while it is erased (`app.resume`, `app.unpause`, `app.cancel`) rejects with
`ExecutionError.Erased`.

The wait relies on every instance: in a rolling deploy, finish the rollout before you ask for an erasure.

What it costs: a lease that is held reads the tree's mark eight times a minute, beside its renewals, and each `fenced`,
`sendOnce` and take of a lease reads it once more. The read is one row by its key.

**The live forks of what is erased go with it** (#1621). A live fork (`app.fork({ dryRun: false })`) holds a copy of its source's
data, and its later turns were made from that copy, so the whole thread of the fork is erased, over forks of forks, whoever owns
the fork: that owner then gets `ExecutionError.Erased`. The lease store keeps the source on the fork's fence row, and the GC never
collects a row that a fork which is not erased names, so an old source still leads to a younger fork. A fork whose source is
blocked by an erasure, erased or no longer known is refused at its start, in the transaction that claims its id. Once the undos
of the request itself have drained, it opens a request for each fork's thread and names them all in its report (`forks`:
thread, job and whether it is erased). It is `completed` only after the last fork's data is gone. Until then it is
`waiting-for-forks` (exit 4, `erase.waiting-for-forks`): its own data is erased, its block stays, and a fork that still runs or
whose store cannot be read keeps no other from its turn. The recovery sweep ends it. A request called off in phase 1 has touched
no fork; one fork's request called off later is opened again, for the source's `erased_at` cannot be undone.

A **file** is kept by its tenant and execution, in a store of its own, so its save looks after itself (#1689): once it
landed, the framework reads whether its tree was erased or collected meanwhile, removes the file again and throws
`ExecutionError.Erased`. Two saves are out of its reach, and may be there beside a `completed` report of an owner or a thread
for a while: one whose process died between the write and that read, and one a bucket applied after its client gave up. The
orphan sweep removes such a file at its first look 30 minutes after it was saved, while an application runs; a tenant's
erasure takes it at once.

A **file store** also keeps that an execution ended: its tenant and execution id, its workflow and the time, no byte and no name of a
file. Written after its tree was erased or collected, it is removed again together with the owner's files. If a completion entry
remains on an erased or collected tree, the orphan sweep removes both once all of the owner's files are older than 30 minutes: each
instance covers completed owners in adaptive hash-position intervals regardless of store list order (at most 100 owners and 10 seconds
per sweep pass), stops a pass after three failures in a row with one warning, and starts the next round an hour after the previous
round began (a restart begins a fresh round). A fileless completion entry goes up to a day after the end on S3 (and immediately on
local-disk erasure); on S3, a purge interrupted between removing the last file and removing the completion mark leaves an expiry so
both completion objects go a day later even for `Ttl.Forever`. A tenant's erasure, or the owner's or the thread's asked for again,
takes a leftover entry at once (except an entry in a bucket whose instance died in the middle of that write, which only a tenant's
erasure takes immediately). Files kept for good (`Ttl.Forever`) are safe: a tree is collected only when no store holds anything of it.

A crash is finished by the recovery sweep on any instance, and a retry returns the same single report. An erasure that
failed is tried again by each instance 5 minutes later; one that met a record it cannot read (`StoreError.UnreadableRecord`,
which waits for an operator) after 5 minutes, then twice as long each time, up to `@Application({ executionLimits: {
maxErasureRetryPause } })`, 6 hours by default, counted by each instance since its start. `app.eraseData` asked again by hand
runs at once. A look of the sweep waits for the erasures it finishes for `executionLimits.erasureLookTimeout`, 10 seconds by
default, then goes on to the runs of instances that died, the erasure beside it. After a
request completes, a repeated `eraseData` for the same selector opens a new job (a re-registered person can be
erased again); an owner nobody knows is a report of zeros.

## Calling a request off

While a request is in phase 1 (`blocked`), `app.cancelErasure(jobId)` / `agboss erase cancel <jobId>` atomically
marks it `cancelled` and releases its block; the trees it already cancelled stay cancelled. Phase 2 (`erasing`) and a
completed request are refused (`erasure.cannot-cancel`, exit 4): `erased_at` cannot be undone. An unknown id is
`erasure.unknown-job` (exit 3).

## The report

What was erased, tombstoned and cleared by store; the threads of the live forks that went with it (`forks`); what was kept and why (cost-ledger amounts, lease rows with opaque
ids and marks); the trees no key reaches (`trees.notSelected`: only a tenant erasure reaches them); the unfinished
undos; and what is out of reach — the tracing backend, logs, backups, in-flight object-storage uploads and the eval
cases in git (counted, at most 100 ids sampled). An owner's erasure says that identities recorded as actors in other
owners' executions are not selected by an owner: an actor has a selector of its own.

## Files of SQLite

SQLite can leave a copy of a deleted row in the unused part of a page, also with `secure_delete`. No query returns it, but the bytes
of the file hold it. So an erasure ends with a rewrite of the file (`VACUUM`) and empties the write-ahead log. This holds for a tenant,
an owner, a thread and an actor.

- **What it costs.** About 0.6 s per 100 MB on a fast SSD (1 GB took 6.5 s), up to ten times that on a slow disk. Meanwhile a
  write of another process waits, for 20 s at most (then it fails with `StoreError.LockTimeout`), and the process that rewrites does nothing
  else; reads of other processes go on. It needs free space of up to
  twice the file: once in the folder of the file, once in SQLite's folder for temporary files.
- **How often.** Once for every request that completes, however many stores live in the file, also when the request found no row. So on a
  large file many erasures one after another cost a rewrite each. A rewrite that could not be made is remembered in the file: the next
  retention sweep of any instance makes up for all of them with one. A sweep of a file that owes nothing rewrites nothing.
- **The limit.** `SqliteDriver({ path, maxErasureRewrite: mb(128) })`: the largest file that is rewritten, `mb(256)` by default. Allow no
  more than your disk rewrites well within those 20 s. `0` means never: then every erasure on SQLite ends as
  `completed-with-residue`.
- **When it cannot.** The file is larger than the limit, the disk is full, or another process holds the file. The erasure has done
  everything else. It ends as `completed-with-residue`, and a notice names the file and the reason. The next retention sweep tries again.
  A file above the limit you rewrite yourself, at a quiet time: `VACUUM`, then `PRAGMA wal_checkpoint(TRUNCATE)`; or raise the limit.
  The file does not learn of a `VACUUM` by hand: once it is within the limit, a sweep rewrites it one more time.
- **A `ttl` alone does not promise this.** What a retention sweep deletes because its time is up is gone for every query, but no rewrite follows,
  so bytes of it may stay in the file. An erasure removes them too, also when the rows were already deleted.
- **What it does not reach.** Backups and copies of the file. The index file of a `SqliteFtsRagSource`: an erasure deletes its passages and
  no search returns them, but their bytes may stay in the file until you delete it and build the index again.

## Files in an S3 bucket (#1400)

An erasure of `S3FileRepository` reads what the bucket answers, and fails where an answer shows that bytes of the erased may stay; asked again, it goes on. What no answer shows is listed last.

- **Whose a file is.** A tenant's files are found by their folder. An owner's are found by the owner's index and then by one listing of the tenant's files, which finds the ones no index entry names: a save that died in the middle, or one that ended while the erasure ran. The framework names a file `<owner>.<number>` or `<owner>.<sha256>`; every other id (its `history-…` and `redacted-…` copies, a very long id, an id of your own) does not tell the owner, so the file's metadata is read. Do not give a file of your own an id that ends like another execution's (`<other>.<number>`): with no index entry it passes for that execution's.
- **An object that cannot be read.** Something the framework did not write may lie in the tenant's folder: an empty upload, a copy made by hand, a note. Whose it is cannot be told, so an erasure of an owner or a thread goes on past it, erases every other file and every other store, and then fails with `StoreError.UnreadableRecord`, whose `ids` name each such key (`key files/…`, below the driver's prefix). It is never recorded as completed: the request stays in phase 2 with its block, and the recovery sweep tries it again after 5 minutes, then after twice as long each time, up to 6 hours (below). What to do: look at each named object; when it is not a file of your application, delete it or move it out of the prefix; when it is one that was damaged, delete it once you have what you need of it. Then ask for the erasure again, which runs at once, or let the sweep do it at its next try. A failure names at most 100 records and says how many more there are. Until then every erasure of an owner or a thread of that tenant ends the same way; a tenant's erasure reads no file and removes such objects too. The empty object a console makes for the tenant's folder itself (`files/<tenant>/`) is passed over.
- **An object the bucket refuses to read** (403: archived to a Glacier class, encrypted under a KMS key of its own, under a policy on its prefix or tag) is told from keys that ended, which get the same answer: at the first refusal the erasure writes one more empty object of its own below `agboss-delete-probe/`, and reads it at each refusal. It can be read: the refused object is read once more, since keys rotated in the middle refuse one request; refused again, the refusal is that one object's, so the erasure goes on past it and fails at its end with it named, as above; restore the object, or let the role read it, and ask again. It cannot: the erasure stops there with the `S3RequestError`. A refused listing, a refused delete and every other status stop it too.
- **What it costs.** Per file of the owner four requests (its metadata read, the file and its entry deleted, the file looked for again), and three more for the `expires/` entry of a file with a `ttl` whose owner completed. Per erasure one listing request for every 1,000 files of the tenant, however many trees are erased, and one read for each of the tenant's files whose id does not tell its owner. A tenant's erasure reads no file: two deletes per file, and it lists the bucket's `completed/` and `expires/` entries once. Every erasure also writes, deletes and lists its probe (below).
- **An upload still in flight** may land after the erasure (`outOfReach.inFlightObjectStoragePuts`): ask for the erasure again once the uploads have ended. A save whose file is erased under it fails with `StoreError.ObjectStorage` and does not write the file again.
- **A request that hangs** is stopped after `S3Driver({ commandTimeout })`, a minute by default, with nothing sent and nothing received (`StoreError.CallTimeout`): the erasure fails and is tried again, it does not wait for ever. An upload counts as moving while the connection takes the file, not while the bucket works on it: what lies in the system's buffers, or in a proxy that takes the whole body before it passes it on, moves unseen, so on a very slow link or behind such a proxy a save can be stopped though it goes on. Raise `commandTimeout` there.
- **A listing** that is cut, is no listing at all (a proxy's page) or names a key that was not asked for fails the erasure (`S3RequestError`).
- **S3 Versioning.** In a bucket that keeps versions a delete only hides the object. An erasure first writes and deletes an empty object of its own, `agboss-delete-probe/<time>/<random id>` below the prefix (it needs the permission to put, as a save does). One that an erasure or a sweep left there, since it died or the bucket refused the delete, holds no data and stays until the first erasure a day or more later. When the bucket answers that delete with `x-amz-delete-marker: true`, as Amazon S3 does, no file is touched and the erasure fails with `StoreError.ObjectStorage` (`store.object-storage`), its message naming the versioning; the `ttl` and orphan sweeps fail with the same error and count no such file. Keep the files in a bucket that never had versioning on (a suspended one still answers so).
- **What no answer of the bucket shows** is the operator's. An S3-compatible server that keeps versions, or deleted objects for a time (soft delete), and does not send that header cannot be told from one that deletes: make sure both are off. S3 Object Lock keeps an object against a delete, S3 Replication keeps the copies in the other bucket, and so do the bucket's backups.
- **An `expires/` entry may outlive an owner's erasure** that runs while a completion or a sweep of the same owner does: ids and a time, no bytes. The `ttl` sweep removes it once its time is up.
- **The sweeps** (a `ttl`, the orphans) go on past a record they cannot read, or that the bucket refuses to read alone (told from keys that ended as above, with an object below `agboss-delete-probe/`), too: every owner behind it is swept, and the sweep fails at its end with each one named (`the files of ended executions could not be removed` in the log, the `error` of `onTtlSweep`), until somebody removes the object or lets the role read it. An owner or a file left over that way is not asked for at every look: an instance leaves it alone for 5 minutes, then twice as long each time, up to `executionLimits.maxErasureRetryPause` (6 hours by default). Every look fails meanwhile (`onTtlSweep`), and the log names each record once per instance, when it was first tried, with the time of the next try. So an object that can be read again is swept at the next try, up to 6 hours later, or at the first look after a restart. An instance remembers 10,000 of them; further ones are tried at every look.
- **A file with a `ttl` saved again just as its sweep removes it** can stay without its `expires/` entry when the sweep dies, or a request of it fails, between the delete of that entry and its look at the file after it: that `ttl` then no longer removes the file. An erasure still finds it.
- **Entries of an earlier version.** An erasure by 0.1.3 could leave `completed/` and `expires/` entries of an owner: ids and times, no bytes. A tenant's erasure removes them; an owner's does not find them, since the mark that led to them is gone. A sweep removes each once its time is up; under `Ttl.Forever` a `completed/` one stays.

## Files in PostgreSQL, MongoDB or MySQL (#1400)

`PostgresObjectDriver()`, `MongoObjectDriver()` and `MySqlObjectDriver()` keep the files in the application's own database, or with a `url` in another.

- **Without a `url`,** the save is refused in its own transaction once its tree is erased. While an erasure still waits for the undos of a tree, those undos can save files; the erasure removes them with the rest.
- **With a `url`,** the files are in a database that does not hold the application's erasure marks. The framework therefore looks after each save whether the tree was erased, and removes the file again. A file written at the moment of an erasure can exist until that look, and after a crash until the orphan sweep, as with S3.
- **A large execution's files** are removed a bounded number to a transaction. An erasure that was cut goes on at its next try, and it completes only once a look finds no file of the erased.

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
- **The external reference.** The reference a channel gave a pause (`externalRef`: a ticket key, a chat message's id) may name
  the person it was asked of, and the framework cannot tell. It is removed from every **closed** pause the actor answered or
  was ever assigned to: from the pause, its trail and its queued notices (`previousExternalRef`), the pause-answer log and the
  kept executions' pauses. It becomes absent; no placeholder replaces it. An **open** pause keeps its
  reference, because whoever is assigned now answers by it, also when it was moved from the actor to somebody else: the report
  names these pauses, and the write that closes one removes it. The channel is then told of the close without the reference, so
  the messages it sent to the other assignees are not updated, and a late click on one is not taken. A pause that replaced the
  actor's keeps its own reference and loses the replaced pause's. The request can be repeated: it then goes over the rows of
  the pseudonym again, which also finds a row that the first time missed because a retention sweep removed others beside it.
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
  write the id, or a closed pause's external reference, back. A tenant that has a rewrite and an instance with no key refuses the write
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
  stores is rewritten and its write-ahead log truncated ([below](#files-of-sqlite)); a file that another process holds ends the
  request as `completed-with-residue` (`agboss erase` exit 4, `erase.completed-with-residue`), never as plain `completed`.
  The text can stay in that log until a later try empties it: every instance tries at each retention sweep and when it
  opens the file; only a reader that never ends its read keeps it there. A repeated request under a
  rotated key finds the unfinished job by either key's hash. After the request is `completed` no byte of the
  file holds the id in clear. Its sealed form goes from the file's unused space with the next retention sweep.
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
none for a sweep's look). A set's local-disk file store is read from its folder, a file's bytes and its metadata as rows. The S3 file store's proof is its bucket's raw keys: an erasure of an owner, a thread or a tenant leaves no `files/`, `owners/`, `completion/`, `completed/` or `expires/` object of the erased, an owner that completed with no file left too; a save and an erasure are cut at every one of their requests, and the erasure after it leaves nothing (#1400). The in-memory
stores have no raw-row reader: their state is private (the record store is an in-memory SQLite database), so `erasure (in-memory)` is
not offered; the SQLite file is the proof for the core.

## The sticky pins of experiments (#1665)

`ExperimentRepository` keeps each online experiment and, per subject, the variant it was first assigned to. The experiments (`agboss_experiments`) name profiles, builds and weights, never a person, and stay. The pins (`agboss_experiment_sticky_pins`) carry the thread, owner or tenant a variant was assigned to and are deleted by tenant, owner and thread; no pin is rewritten for an actor's anonymisation.

## The reflection rollups (#1664)

`ReflectionRollupRepository` keeps five collections. `agboss_reflection_rollups` holds counters and component names per tenant and hour, no person, and is deleted by tenant. `agboss_reflection_counted_runs` holds the ids of the runs already counted, for 48 hours, and is deleted by tenant and with its tree. `agboss_reflection_anomalies` holds the structure of single runs and, sealed, a masked preview, and is deleted by tenant, owner, thread and root; no sample is rewritten for an actor's anonymisation. `agboss_reflection_scores` holds one row per run and judge that `scoreSample` claimed: ids, a digest of the judge, the verdict and its cost; it is deleted by tenant, owner, thread and root, and by the sweep when the run's history record would be. Its verdict is written only when the tree is not erased, so one that comes back late is dropped. `agboss_reflection_score_requests` holds digests of the keys a `scoreSample` was asked under and its report, counts and cost only, for 24 hours; it names no person and is deleted by tenant. A write for an erased tree, or for keys an unfinished erasure blocks, is refused inside its own transaction.

## The execution stream (#1613)

`ExecutionStreamRepository` keeps one timeline of events per execution tree. Its two collections, `execution_stream_heads` and `execution_stream_events`, are deleted by tenant, owner, thread and root; the event is masked before it is kept and carries no actor, so an actor's anonymisation never rewrites a stream row. Every write and every read looks at the tree's `erased_at` inside its own step and fails with `ExecutionError.Erased`, so a writer frozen across an erasure leaves nothing in the raw rows.

`ScheduleRepository` (#1615) keeps three collections. A row of `agboss_schedule_fires` goes with the tree it started. A row of `agboss_schedules` belongs to a tenant, so only a tenant's erasure reaches it: the operator's pause reason is cleared, and the schedule is paused for good with `erased_at` set. A slot that a schedule had reserved for the tenant before it moved to another one goes too. It cannot be resumed, and a deployment that declares a schedule for the same tenant is refused; an erasure of an owner or a thread names the collection in `notSelected`.

**The tenant's id stays** in `agboss_schedule_erased_tenants (tenant_id, erased_at)` after a tenant's erasure, as it does in the request's own row (`agboss_erasure_jobs`) and in the fence rows of its trees (`agboss_tree_fences.erased_at`): the id and an instant, nothing a person wrote. The code of the application still names the tenant in `@Schedule({ tenant })`, so without the mark the next deployment would start the tenant's schedules again and write new data for a tenant that was erased. The mark is the schedules' own because the declaration checks it in the transaction that writes the row, and the leases, which hold the other two, may be in another database. `app.readmitTenant(tenantId)` deletes it when the tenant begins anew: the next declaration may give it schedules, and nothing that was erased comes back.
