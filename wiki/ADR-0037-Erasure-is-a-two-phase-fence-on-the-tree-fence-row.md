# ADR-0037: Erasure is a two-phase fence on the tree-fence row

Status: accepted (#1469, #1471, #1336; #1453 decisions 25 and 46). Builds on [ADR-0030](ADR-0030-A-cancel-is-a-fence) (a cancel is a fence) and supersedes its amendment of #1117, "the mark lives on the tree's lease row".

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
   touching `agboss_tree_fences` only, and only then erases by the data map.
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
