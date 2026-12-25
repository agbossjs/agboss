# ADR-0037: Erasure is a two-phase fence on the tree-fence row

Status: accepted (#1469, #1470, #1471, #1336; #1453 decisions 25, 46, 55, 61 and 70). Builds on [ADR-0030](ADR-0030-A-cancel-is-a-fence) (a cancel is a fence) and supersedes its amendment of #1117, "the mark lives on the tree's lease row".

## Context

Erasing a tenant, an owner, a thread (or anonymising an actor) must stop every writer that still moves the
erased executions, and prove that none writes afterwards. The cancel fence (#909) alone cannot: it is bypassed by
`isCompensation` writes, it is not checked by `OutboundCallRepository.markCompleted` / `markFailed`, and
stores that are not fenced do not read it. Its mark also lives on the root's lease row, which a child's fenced
transaction locks `FOR SHARE` and the root's renewal locks `FOR UPDATE` (#1336): a long fenced write abandons the
root's holder. Erasure builds on the cancel mark, so the mark gets its own row once, with the erasure fields in
it from the start, and the schema is not reshaped twice.

## Decision

1. **A separate tree-fence row, `agboss_tree_fences`**, one per execution tree (root), that lease renewals never
   lock. It holds: `cancel_requested_at`, `stop_mode`, `fenced_through_token`, an irreversible `erased_at`,
   and the `frameworkHold` state (`held_at`, `lift_at`, `hold_epoch`, reason, build; #1458). The row is inserted
   in the same transaction as the initial claim of the execution id, which also checks the active
   `erasure_blocks`.
2. **`erased_at` is irreversible.** Once set it is never cleared. `fenced_through_token` is raised atomically by
   `InterruptMode.Immediate` for a `frameworkHold`; a fenced write whose token is at or below it is refused.
   `checkTreeFence` reads `cancel_requested_at`, `fenced_through_token` and `erased_at`.
3. **Two phases.** Phase 1 blocks and drains: an active `erasure_blocks` record refuses new executions, resumes,
   A2A and MCP starts for the selector; every live tree in scope gets `cancel_requested_at`, its pauses are
   withdrawn and open undos run within `undoDrainTimeout` (fail closed by default; `abandonUndo: true` proceeds
   and reports them). Phase 2 commits `erased_at` on each tree's row in a standalone single-row transaction
   touching `agboss_tree_fences` only, and only then erases by the data map. A tree that cannot be marked fails the request before any
   store erases, `abandonUndo` included (`erasure.trees-failed`).
4. **After `erased_at`, the fence refuses every payload write for the tree**, including `isCompensation` writes,
   `OutboundCallRepository.markCompleted` / `markFailed`, `A2ADirectMessageRepository.markCompleted`, the
   direct transactional `PostgresCheckpointSaver` (it reads `erased_at FOR SHARE` in the same transaction as
   `put` / `putWrites`; a missing `tenant_id` fails closed), records, history, pauses, queue rows and tree keys.
   Opaque ids, fence tokens and the marks themselves stay.
5. **Redis carries the same fact as a permanent `e` flag in `lease-marks`.** Strict order: the database
   `erased_at` commits first; then Redis runs, atomically, `HSET lease-marks e 1`, `HDEL lease-marks r` and
   `DELETE_TREE`. Both the `SAVE` and the `PUBLISH_MARKS` scripts are guarded on `e == '1'`, so a thawed worker
   can neither enqueue nor re-inject an erased pause reason. The flag needs a durable, no-eviction Redis.
6. **Lock order (PostgreSQL).** Every multi-row transaction takes locks in one order:
   `agboss_execution_leases` (child) -> `agboss_fenced_effect_marks` -> `agboss_tree_fences` -> `LOCK_THREAD`.
   MongoDB has no `FOR SHARE`: transactions touching `agboss_tree_fences` are short with bounded `WriteConflict`
   retries. Both are verified by concurrency tests.
7. **Durable jobs.** An erasure is a row in `agboss_erasure_jobs`, resumed by the recovery sweep; the block stays
   active until `completed`, and the single report is idempotent.

## Consequences

- A root's renewal no longer meets a child's fence lock; the cancel mark keeps #1302's guarantee (the root's
  mark read is fenced).
- All payload-writing stores check one row, so a writer that outlives the erasure is refused by the same rule
  everywhere.
- The store contracts change once (#1043); the PostgreSQL, MongoDB and Redis stores follow. 0.1.2 does not
  promise a rolling deployment from 0.1.1 (decisions 21 and 23).
- Deleting an `agboss_threads` owner tombstone intentionally lets the `threadId` be reused.

## Data Map (#1470)

Erasure, retention sweeps and `eval mine-traces` (#1030) read one source of where personal data lies: a **data
map** that every store contract declares, the way it declares its backend. A store without a declaration does
not assemble (`[store.data-map-missing]`, a project's own store included); `agboss describe` prints the map
(`--json` carries it). A declaration says four things per store:

- **What its rows hold**: payloads (inputs, outputs, scope values, pause asks and answers, memory summaries,
  file bytes, retrieved chunks, fenced-effect results, outbound call requests and results, mesh MCP responses,
  A2A tasks and messages), identities, amounts, or none. A payload is a payload whether it is sealed (#1401) or
  not: the sealed agent-loop checkpoint is erased like any other.
- **How erasure handles it**: `delete`, `payload-tombstone` (keeps the idempotency key or mark, nulls the
  payload), `clear-field` (a free-text field), or `keep` (metadata only).
- **The keys its rows carry**: tenant, owner, thread, root execution, each one indexed on the clean 0.1.2
  schema (decisions 24, 25 and 46). A store that declares a key it cannot select by fails its conformance
  suite.
- **Where an actor's identity sits**: the field that says who answered a pause, who was assigned, who gave a
  command. A store that holds an identity and does not say where fails its conformance suite, which names the
  field.

Every storage layer is in the map:

- `@DatabaseStorage` stores: records, summaries, execution history, pauses, paused executions, pause answers,
  pause notices, thread status transitions, tree keys, queue rows, the two checkpoint tables
  (`agboss_checkpoints`, `agboss_checkpoint_writes`, decision 61), `FencedEffectRepository`,
  `OutboundCallRepository`, `MeshRequestRepository` (tenant-keyed unless the optional `ownerId` and `threadId`
  are propagated), `A2ATaskRepository` (with `agboss_a2a_messages`, so a thread or owner erasure reaches the
  messages), `A2ADirectMessageRepository`, the `agboss_threads` owner tombstones, `agboss_erasure_jobs` and the
  actor rewrite table.
- `@ClusterStorage` coordination stores (Redis): the child queue and the `lease-marks` hash.
- `@ObjectStorage` (`FileRepository` over `S3Driver`, `LocalDiskDriver`, `InMemoryObjectDriver`), keyed by root
  execution or attempt id.
- `@Rag` and `RagSource`: `RagScope.Tenant` is erased with a tenant, `RagScope.Owner` with an owner or a tenant;
  `RagScope.Shared` is never touched.

The actor-bearing stores (`pauses`, `paused_executions`, `pause_notices`, `pause_answers`,
`thread_status_transitions`, `outbound_calls` with the operator who settled a call (#1843), and
`execution_history` with its embedded pauses, outbound calls, `steps[].approvals[].by` and
`children[].steps[].approvals[].by`) carry an indexed `actor_ids`, so anonymising an actor never scans a table
or a collection. `PauseActor` carries only `{ id, orgId? }` (decision 73); `orgId` is kept by default
(`anonymiseOrgId` opts in). `PauseRecord.externalRef` and `PauseTrailEntry.externalRef` are the external ticket
or CI reference: a payload, erased on a tenant, owner or thread erasure, and on an actor's for the closed pauses
that actor answered or was assigned to (#1867). `ExecutionAuditLogRepository` holds
opaque identities and tokens only: no actor, owner or free text.

The map does not inspect content or classify fields inside a payload: PII policies do that.

## Selectors

One operation, `app.eraseData` (`agboss erase <tenant|owner|thread|actor|status>`, `--dry-run`, an explicit
`--confirm <selector>` in a non-TTY shell), replaces `app.deleteTenantData`. Every request is a durable
`agboss_erasure_jobs` row (decision 7 above).

- **`tenant`, `owner`, `thread`** erase by the key. Each sets an active `erasure_blocks` for the selector, runs
  the two phases above, then each store executes its map action. An owner's erasure erases what the owner's key
  selects (the threads that owner holds and everything under them); an execution without an `ownerId` is erased
  by thread or tenant only. An unknown owner returns a report of zeros, not an error.
- **`actor`** pseudonymises, it does not delete (decision 129: the operation is keyed pseudonymisation, GDPR Art. 4(5) — the
  public names keep `anonymise*`, and the docs, the CLI output and the report's notices say what it is: while an instance
  holds the key a low-entropy id can be checked by brute force; it is irreversible only once the key is rotated out and
  destroyed, so a dedicated `anonymisationSecret` and high-entropy opaque actor ids are recommended). An actor's id and an owner's id are two spaces the application
  defines, so the framework never guesses they are one person, and an owner's erasure reports that actors'
  traces in other owners' executions are not selected by it and names this selector. On request the actor's
  identity is replaced, in every actor-bearing store of the map, by one deterministic, tenant-scoped one-way
  pseudonym: `"anon:" + HMAC(anonymisationKey, ["actor-pseudonym", tenantId, actorId])` (first 32 hex), the input
  a JSON array so no delimiter collides and the domain apart from the lookup hash's `["actor-lookup", …]` (knowing a
  pseudonym never gives the hash), an organisation's `"anon-org:" + HMAC(…, ["actor-org", tenantId, orgId])` when
  `anonymiseOrgId`. One person's pseudonyms of two tenants cannot be linked. The decisions, their times and every
  other owner's data stay: "one actor approved these fourteen requests" stays readable without saying who. Only
  `actor.id` and the assignees are rewritten — in a pause (`pause`, `answer`), a paused run's pending pauses, a
  mailbox's notices, the pause-answer log, a status transition's `actor` and a kept execution's `pauses[]` and
  `children[].pauses[]` — never a payload, with one exception:
  - **External reference (#1867).** A channel's reference may name the person asked, and the framework cannot tell, so it
    is removed (absent, no placeholder) from every closed pause the actor answered or was ever assigned to: the pause, its
    trail, its queued notices, the pause-answer log and `pauses[]` / `children[].pauses[]` of a kept execution. A write
    that comes later applies the same rule, by the raw id or the pseudonym. An open pause with other assignees keeps its
    reference, the report names it, and the write that closes the pause removes it.
  - **Rewrite table.** `agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id)`, written in the
    transaction that opens the actor's job and read by every write to an actor-bearing store, so an execution that
    is `Running` and finishes concurrently cannot write the raw `actor.id` (or `orgId`) back; a tenant's erasure
    deletes its rows. Raw `actor.id` is also no longer embedded in `AgentLoopState.approvals`,
    `AgentLoopState.messages` or an LLM prompt: `ApprovalRecord.by` is `"an approver"`, `"the thread's owner"` or the
    channel's name (decision 122).
  - **Index.** The stores keep the raw ids in `actor_ids`, never hashes, so retiring an old `piiSecret` never leaves
    historical rows unfindable. In SQLite `agboss_actor_index (tenant_id, actor_id, store, ref)` (unique per
    `(tenant_id, actor_id, store, ref)`, indexed by `(tenant_id, actor_id, store)`) is written in the transaction of
    each store's write and of the anonymisation, and an `AFTER DELETE` trigger on each of the six tables drops what a
    deleted row indexed; the Data Map declares it (`Delete` by `Tenant`). In memory the rows are scanned. PostgreSQL
    keeps `actor_ids TEXT[]` with a GIN index, MongoDB `actorIds` with a multikey index, #1043.
  - **Key and rotation (decision 61).** `anonymisationKey` is derived by HKDF with
    `PiiKeyPurpose.ActorAnonymisation = "agboss/pii/actor-anonymisation/v1"` from `piiSecret`, or taken from an
    optional dedicated, non-rotating `@DatabaseStorage({ anonymisationSecret })`. Without a cluster-shared
    secret it fails closed: never an ephemeral per-instance random key. During a `previousPiiSecret` rotation
    the rewrite lookups, the dedup of an unfinished job and `eraseData({ actorId })` probe the lookup hash under
    the current and the previous key and reuse an existing pseudonym (a `current` row beside the old one); the
    index does not depend on the key. The job keeps the lookup hash and, while it runs, the actor's id sealed
    (AES-256-GCM, `PiiKeyPurpose.ErasureJobSeal`, the previous key opening what it sealed), so a crash is
    finished by any instance and no pseudonym moves mid-rotation; the sealed id is wiped in the transaction
    that completes or calls off the job. A SQLite file is rewritten (`VACUUM`) before the request completes, since `secure_delete`
    alone can leave a copy of a moved row in a page's unused part; where it is not, the request ends as `completed-with-residue`. The sealed id, wiped
    after that, owes a rewrite of its own, which the next retention sweep makes. After the old key is retired, an unrelated later request yields a fresh, unlinkable pseudonym
    unless the dedicated `anonymisationSecret` is used.
  - **Open pauses.** An actor who is the sole assignee of an open `Pending` pause blocks anonymisation, fail
    closed: the blocking pause ids are returned for `reassignPause`, unless `reassignOpenPausesTo` is given.
- **The report** says what was erased by store, what was payload-tombstoned, what was kept and why, any open
  undo left by `abandonUndo: true`, and what is out of reach. The out-of-reach list is bounded
  (decisions 55 and 61): `outOfReach.gitEvalCases` carries the selector, the counts and at most 100 sample
  execution and thread ids, with an optional streamed `--provenance-manifest-out <file.jsonl>` and
  `agboss eval find-provenance --tenant|--thread|--execution|--from-file`, so the runtime stays decoupled from git
  and a 500 000-execution tenant does not exhaust memory, a MongoDB document or `ARG_MAX`. Eval cases promoted
  by #885 hold synthetic surrogates, not real PII.

## What stays without PII, and why

The erasure leaves only what holds no personal data and what other guarantees need:

- **Opaque ids** (`tenantId`, `ownerId`, `threadId`, execution ids): by contract never personal data; they key
  the rows that remain.
- **Fence state**: lease rows with their ids, fence tokens and permanent marks, and the `agboss_tree_fences` row
  itself (`erased_at`, cancel and stop marks, the fenced-through token). The free-text `external_pause_reason`,
  in the database and as `r` in the Redis `lease-marks`, is cleared. These must outlive the data: a writer that
  wakes after the erasure is refused by the very row that proves it.
- **Idempotency keys and marks of side effects**: `FencedEffectRepository` and `OutboundCallRepository` keep the
  key, the mark and `erased = true` while `result`, `request`, `origin`, `record` and `failure.message` are
  nulled. This keeps the double-charge protection (P2, P3) alive for a replayed business key; a replay returns
  `EffectErasedError`, checked before the fingerprint comparison.
- **Amounts**: the cost ledger keeps money figures for accounting, without any identity or text.
- **Audit-log rows**: opaque identities and tokens only.
- **The decisions of an anonymised actor**, with their times, under a pseudonym; the free text an actor wrote in a
  decision is not searched for a name and stays (erasure is by key, not by content). The audit trail of an
  approval a project must keep by law is the project's decision: both actions exist and the report says what each
  did.
- **Out of reach**: traces already sent to a tracing backend, logs, backups, in-flight external object-store
  PUTs outside a database transaction, and eval datasets in git. The report names them; the proof of #1472 states
  the same boundary and its assumptions (a durable, no-eviction Redis for the `e` flag, decision 46).
- A deleted `agboss_threads` owner tombstone lets its `threadId` be reused.

The framework gives the means and the report, not a compliance certification.

## Amendment: what erasure does to the stores around the fence (#1469, #1471; #1453 decisions 25 and 46)

8. **Payload tombstoning keeps the double-charge guarantee.** `FencedEffectRepository` and
   `OutboundCallRepository` keep their idempotency keys and marks and null every payload (`result`, `request`,
   `origin`, `record`, `failure.message`), setting `erased = true`. `EffectKey` carries `ownerId`, `threadId`
   and `rootExecutionId`, so a store selects by them. A replay against a tombstoned key returns a typed
   `EffectErasedError` **before** the fingerprint-conflict check — a conflict check would read the payload.
9. **`erasure_blocks` is checked atomically where a new thing starts.** `claimExecutionId` checks it in the
   transaction that inserts the initial `agboss_tree_fences` row, for a root and for a child alike (a child
   is claimed under its root's tenant, owner and thread). `MeshRequestRepository.saveIfAbsent` and
   `A2ADirectMessageRepository.saveIfAbsent` check it in their own transaction, and
   `A2ADirectMessageRepository.markCompleted` also requires `erased_at IS NULL`. A start refused here leaves no row.
10. **A child's fenced write finds its root's fence row** by the key's `rootExecutionId` (`cancelTreeOf`), never
    by its own lease execution: the fence row is one per tree, keyed `(tenantId, rootExecutionId)`, so a
    child's `erased_at`, cancel and fence checks read the same row its root's do.
11. **Phase 2 clears the free-text pause reason in the database too.** `external_pause_reason` is cleared on
    the stored row (DB), then `r` in Redis `lease-marks` (`HDEL`); lease and fence rows keep opaque ids, tokens
    and marks only.
12. **The Redis `e` flag needs a durable, no-eviction Redis.** Under `RedisDurabilityOptOut` it is not a
    guarantee unless the store verifies `erased_at` against the database (#1472, redis#32).
13. **SQLite and in-memory stores.** One table `agboss_tree_fences` with the columns of decision 1 beside
    `execution_leases`; no lock order is needed there: SQLite writes in `BEGIN IMMEDIATE` (one writer on the
    file), the in-memory stores in one synchronous step, so no two rows are locked across a wait. The lock
    order of decision 6 is for PostgreSQL only; MongoDB uses short transactions with bounded retries.

### Answers of the spec owner (Decision 80)

- **One monotonic `fenced_through_token` per tree** (`GREATEST`), on `agboss_tree_fences` beside
  `cancel_requested_at`, `stop_mode`, the operator pause, the framework hold and `erased_at`. The lease row
  keeps the lease alone (holder, token, expiry).
- **`stop_mode` moves** to the fence row, and `checkTreeFence` checks all four fences — `erased_at`,
  `cancel_requested_at`, `stop_mode = Immediate`, `fenced_through_token >= token` — in one read of one row.
- **Two PostgreSQL checkpoint tables**, `agboss_checkpoints` and `agboss_checkpoint_writes`, bytes inline
  (decision 61 supersedes the three tables of decision 46).
- This ADR is the one ADR of #1469: the data map, the selectors, actor anonymisation and what stays are added
  to it before #1470 and #1471.

### Amendment: calling a request off, and the tree with no fence row (#1471; #1453 decision 116)

- **A request in phase 1 can be called off.** `ErasureStatus.Cancelled` is a terminal status of a job: the lease store's
  `cancelErasure(jobId)` is one conditional update (`WHERE status = 'blocked'`) that sets it, deletes the block's row and
  raises the runner's epoch, so of a cancel and a runner that moves the job to phase 2 exactly one wins; a runner
  that was draining finds its next save refused. In phase 2 and after completion it is refused (`erasure.cannot-cancel`):
  `erased_at` is irreversible. A completed or cancelled job no longer counts as the unfinished job of its selector, so a
  repeated request opens a new one. `app.cancelErasure`, `app.erasureStatus`, `agboss erase cancel|status`.
- **A fence row is born by a claim that carries a key**, never by a keyless one. A root whose thread id is minted after
  its first claim leaves no fence row if the mint is refused or the process dies before the claim that names the thread;
  a tenant erasure finds such a tree through `execution_ids` (its root, no fence row), marks it (`markErased` creates the
  row) and so refuses every later claim of it. An owner's or a thread's erasure does not select it (no key names it), and
  the report counts it in `trees.notSelected`.
- **`ApprovalRecord.by` is a label, not an id** (decision 118): `"an approver"` for a delegate's answer. The actor's id
  stays in the pause's own records.
