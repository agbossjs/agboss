import type { DatabaseSync } from "node:sqlite";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import { z } from "zod";
import { checkedInterruptMode } from "../../app/interrupt-mode.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";
import { isLeaseOfAnother, type TreeEndGuard } from "../finishing-lease.js";
import type { TreeMarks } from "../execution-lease-contract.js";
import {
  sqliteStatusLog,
  type FinishingLease,
  type NewStatusTransition,
} from "../../turns/index.js";
import { refusesStop, undoMarksOf } from "../execution-undo.js";
import { sqliteUndoFenceOf, UndosColumn } from "./sqlite-undo.js";

/**
 * The stop mark on a SQLite file (#1341b): the columns `stop_requested_at` and `stop_mode` of the
 * tree's row of `agboss_tree_fences`, written by the lease store's `requestStop` and read by both
 * fencing stores inside their own `BEGIN IMMEDIATE` transactions (`checkSqliteCancel`). Never
 * cleared; the mode only escalates, `after-step` to `immediate`.
 */

const StopRow = z.object({ stop_mode: z.enum(InterruptMode).nullable() });

/** The mode of the tree's stop mark; `undefined` for a tree never stopped. */
export function stopModeOf(
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): InterruptMode | undefined {
  const row = database
    .prepare(
      "SELECT stop_mode FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  return row === undefined ? undefined : (StopRow.parse(row).stop_mode ?? undefined);
}

/**
 * Marks the tree's stop at `now` (ms) on its fence row, in the caller's transaction: once, escalated
 * from `after-step` to `immediate`, never lowered. The history row is written only when this call set or escalated the mark.
 * `false`: the undo of the whole tree has begun, nothing written; a held tree's stop is marked as such, for good.
 */
export function markedStopRequested(
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  stop: {
    readonly mode: InterruptMode;
    readonly now: number;
    readonly transition?: NewStatusTransition;
  },
): boolean {
  // an erased tree takes no mark and no history row (#1604)
  refusedIfErased(database, tree, "requestStop");
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isFenceCollected(database, tree)) return true;
  const fence = sqliteUndoFenceOf(database, tree);
  if (refusesStop(fence)) return false;
  if (fence.isHeld && !fence.isHeldStop)
    database
      .prepare(
        "UPDATE agboss_tree_fences SET is_held_stop = 1 WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .run(tree.tenantId, tree.rootExecutionId);
  const before = stopModeOf(database, tree);
  const isEscalated = before === InterruptMode.AfterStep && stop.mode === InterruptMode.Immediate;
  if (before !== undefined && !isEscalated) return true;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, stop_requested_at, stop_mode)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         stop_requested_at = COALESCE(agboss_tree_fences.stop_requested_at, excluded.stop_requested_at),
         stop_mode = excluded.stop_mode`,
    )
    .run(tree.tenantId, tree.rootExecutionId, stop.now, stop.mode);
  if (stop.transition !== undefined)
    sqliteStatusLog(database).appended(stop.transition, new Date(stop.now));
  return true;
}

const MarksRow = z.object({
  is_cancelled: z.number().transform(Boolean),
  stop_mode: z.enum(InterruptMode).nullable(),
  undos: UndosColumn,
  is_held_stop: z.number().transform(Boolean),
});

/** The marks of the tree's fence row in one read: its cancel, its stop, its undos and the held stop. */
export function marksOf(
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): TreeMarks {
  const row = database
    .prepare(
      `SELECT cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, undos, is_held_stop
       FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  if (row === undefined) return { isCancelRequested: false };
  const {
    is_cancelled: isCancelRequested,
    stop_mode: mode,
    undos,
    is_held_stop: isHeldStop,
  } = MarksRow.parse(row);
  const stop = mode === null ? {} : { stop: { mode } };
  return { isCancelRequested, ...stop, ...undoMarksOf({ undos, isHeldStop }) };
}

const LeaseRow = z.object({ lease_epoch: z.number(), holder_instance_id: z.string() });

/** The token and the holder of the tree's lease row; `undefined` for a tree never leased here. */
function leaseRowOf(
  database: DatabaseSync,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
): FinishingLease | undefined {
  const row = database
    .prepare(
      `SELECT lease_epoch, holder_instance_id FROM execution_leases
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  if (row === undefined) return undefined;
  const { lease_epoch: token, holder_instance_id: holderInstanceId } = LeaseRow.parse(row);
  return { token, holderInstanceId };
}

/**
 * What a tree's rows of this file say to a write that ends it (#1341b, #1850): its marks and its lease, read by the SQLite
 * records inside the write's own `BEGIN IMMEDIATE`, which a mark's and a take's serialize with.
 */
export function sqliteEndGuardOf(database: DatabaseSync): TreeEndGuard {
  const isLeaseLost: TreeEndGuard["isLeaseLost"] = (tree, lease) =>
    lease !== undefined && isLeaseOfAnother(leaseRowOf(database, tree), lease);
  return {
    isLeaseLost,
    isInterrupted: (tree, lease) => {
      const marks = marksOf(database, tree);
      return marks.isCancelRequested || marks.stop !== undefined || isLeaseLost(tree, lease);
    },
  };
}

/** `markedStopRequested` in a `BEGIN IMMEDIATE` of its own, like every fenced method, so the mark and its row serialize with them. */
export function stopRequestedOn(
  connection: SqliteConnection,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  stop: {
    readonly mode: InterruptMode;
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
  },
): boolean {
  checkedInterruptMode("requestStop", stop.mode);
  return connection.transaction(() =>
    markedStopRequested(connection.database, tree, {
      mode: stop.mode,
      now: stop.now,
      ...(stop.transition ? { transition: stop.transition } : {}),
    }),
  );
}
