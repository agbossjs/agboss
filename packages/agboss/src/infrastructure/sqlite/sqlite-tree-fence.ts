import {
  cancelFencedOf,
  erasedFencedOf,
  pauseFencedOf,
  stopFencedOf,
} from "../../app/cancel-fenced.js";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import type { DatabaseSync } from "node:sqlite";
import { sqliteStatusLog, type NewStatusTransition } from "../../turns/index.js";
import { z } from "zod";
import { InterruptMode } from "../../app/interrupt-types.js";
import type { EffectKey } from "../effect-key.js";
import { cancelTreeOf } from "../issued-keys.js";
import type { CancelRequestOptions } from "../execution-lease-contract.js";
import { stopRefusesWrite } from "../execution-undo.js";
import { UndosColumn } from "./sqlite-undo.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";

/**
 * The cancel mark on a SQLite file (#909, #1117, #1336): the column `cancel_requested_at` of the
 * tree's row of `agboss_tree_fences` (`sqlite-lease-schema.ts`), written by the lease store's
 * `requestCancel` and read by both fencing stores inside their own `BEGIN IMMEDIATE` transactions —
 * which the mark's write in a `BEGIN IMMEDIATE` of its own serializes with. Never cleared: no
 * retention, release, retire or take of the lease lifts it, for none of them writes this table.
 */

/**
 * Marks the tree's cancel at `now` (ms) on its fence row: once, a repeat changes nothing. A tree
 * with no lease yet (a cancel before its first acquire) has the fence row and no lease row, so its
 * acquire is token 1 and no takeover. With `expectedHoldEpoch` (#1552) only while the row holds the tree at that epoch
 * with no lift latched — read in the caller's `BEGIN IMMEDIATE` — else `false`, nothing written.
 */
export function markedCancelRequested(
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  request: {
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
    readonly options?: CancelRequestOptions | undefined;
  },
): boolean {
  // an erased tree takes no mark and no history row (#1604): before every other check, in the caller's transaction
  refusedIfErased(database, tree, "requestCancel");
  const { now, transition, options } = request;
  const expected = options?.expectedHoldEpoch;
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again (and nobody holds it, so
  // a cancel bound to a hold is refused)
  if (isFenceCollected(database, tree)) return expected === undefined;
  if (expected !== undefined && !isHeldAt(database, tree, expected)) return false;
  const wasMarked =
    database
      .prepare(
        `SELECT 1 AS found FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?
         AND cancel_requested_at IS NOT NULL`,
      )
      .get(tree.tenantId, tree.rootExecutionId) !== undefined;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, cancel_requested_at)
       VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         cancel_requested_at = COALESCE(agboss_tree_fences.cancel_requested_at, excluded.cancel_requested_at)`,
    )
    .run(tree.tenantId, tree.rootExecutionId, now);
  // the mark and its history row are one transaction: the caller's `BEGIN IMMEDIATE` (#1341d)
  if (transition !== undefined && !wasMarked)
    sqliteStatusLog(database).appended(transition, new Date(now));
  return true;
}

/** Whether the tree's fence row holds it at `epoch` with no lift latched (#1552), in the caller's transaction. */
const isHeldAt = (
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  epoch: number,
): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?
       AND hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId, epoch) !== undefined;

/**
 * The cancel check of the SQLite stores, inside the caller's transaction: the key's tree — its
 * fence row — carries the mark and the key is not an undo's → `ExecutionError.CancelFenced`,
 * nothing written or sent. After the lease and mark checks and, for an effect, after the key's
 * lookup.
 */
export function checkSqliteCancel(database: DatabaseSync, key: EffectKey): void {
  const { tenantId, rootExecutionId } = cancelTreeOf(key);
  const row = database
    .prepare(
      `SELECT cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, fenced_through_token, undos,
         is_held_stop,
         COALESCE((SELECT lease_epoch FROM execution_leases AS lease
           WHERE lease.tenant_id = fence.tenant_id AND lease.root_execution_id = fence.root_execution_id), 0)
           AS lease_epoch
       FROM agboss_tree_fences AS fence
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tenantId, rootExecutionId);
  if (row === undefined) return;
  const {
    is_cancelled: isCancelled,
    stop_mode: stopMode,
    fenced_through_token: fenced,
    lease_epoch: epoch,
    undos,
    is_held_stop: isHeldStop,
  } = FenceRow.parse(row);
  // a pause fenced the root lease through a token (#1341c): its holder at or below it is stale, and
  // so is every child's write while the root's current token is the fenced one (a child's own token
  // says nothing of the pause: every write of the tree looks at the root's row)
  if (fenced !== null) {
    const isStale =
      key.leaseExecutionId === rootExecutionId ? key.token <= fenced : fenced >= epoch;
    if (isStale) throw pauseFencedOf(key);
  }
  const isUndo = key.isCompensation === true;
  const isStopped = !isCancelled && stopMode === InterruptMode.Immediate;
  if (stopRefusesWrite({ undos, isHeldStop, isStopped }, { isUndo, undoId: key.undoId }))
    throw stopFencedOf(key);
  if (isCancelled && !isUndo) throw cancelFencedOf(key);
}

const FenceRow = z.object({
  is_cancelled: z.number().transform(Boolean),
  stop_mode: z.string().nullable(),
  fenced_through_token: z.number().nullable(),
  lease_epoch: z.number(),
  undos: UndosColumn,
  is_held_stop: z.number().transform(Boolean),
});

/**
 * The erasure check of the SQLite stores (#1336, ADR-0037), inside the caller's transaction and for
 * every fenced operation — an undo's and a call's ending too: the key's tree carries `erased_at`
 * (irreversible) → `ExecutionError.Erased`, nothing written. Before every other check.
 */
export function checkSqliteErased(database: DatabaseSync, key: EffectKey): void {
  const { tenantId, rootExecutionId } = cancelTreeOf(key);
  const found = database
    .prepare(
      `SELECT 1 AS found FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL`,
    )
    .get(tenantId, rootExecutionId);
  if (found !== undefined) throw erasedFencedOf(key);
}
