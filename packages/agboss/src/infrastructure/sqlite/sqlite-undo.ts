import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { pauseFencedOf } from "../../app/cancel-fenced.js";
import { scopeKeyOf } from "../../app/lease-lost.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import {
  assertTreeUndoByRoot,
  BeginUndoAnswer,
  begunUndoOf,
  finishedUndoOf,
  UndoScope,
  UndoState,
  type UndoFence,
  type UndoLease,
  type TreeUndoMark,
  type UndoRequest,
} from "../execution-undo.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";

/** The undos on the SQLite fence row (`execution-undo.ts`): each call one `BEGIN IMMEDIATE` transaction. */

/** The column `undos`: the entries as JSON, `NULL` for none. */
export const UndosColumn = z
  .string()
  .nullable()
  .transform((text): unknown => (text === null ? [] : JSON.parse(text)))
  .pipe(
    z.array(z.object({ undoId: z.string(), scope: z.enum(UndoScope), state: z.enum(UndoState) })),
  );

const flag = z.number().transform(Boolean);
const UndoFenceRow = z.object({
  undos: UndosColumn,
  is_held_stop: flag,
  is_stopped: flag,
  is_cancelled: flag,
  is_held: flag,
  fenced_through_token: z.number().nullable(),
});

const NO_FENCE = {
  undos: [],
  isHeldStop: false,
  isStopped: false,
  isCancelled: false,
  isHeld: false,
  fencedThroughToken: null,
} as const;

/** What of the tree's fence row decides about an undo and a stop, in the caller's transaction. */
export function sqliteUndoFenceOf(
  database: DatabaseSync,
  tree: ExecutionTree,
): UndoFence & { readonly fencedThroughToken: number | null } {
  const row = database
    .prepare(
      `SELECT undos, is_held_stop, stop_mode IS NOT NULL AS is_stopped,
         cancel_requested_at IS NOT NULL AS is_cancelled,
         hold_reason IS NOT NULL AND lift_at IS NULL AS is_held, fenced_through_token
       FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  if (row === undefined) return NO_FENCE;
  const fence = UndoFenceRow.parse(row);
  return {
    undos: fence.undos,
    isHeldStop: fence.is_held_stop,
    isStopped: fence.is_stopped,
    isCancelled: fence.is_cancelled,
    isHeld: fence.is_held,
    fencedThroughToken: fence.fenced_through_token,
  };
}

/** Whether the lease is live, the caller's own and one of the tree. */
const holdsLease = (
  database: DatabaseSync,
  tree: ExecutionTree,
  lease: UndoLease,
  now: number,
): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM execution_leases AS lease
       WHERE tenant_id = ? AND root_execution_id = ? AND holder_instance_id = ? AND lease_epoch = ?
         AND released = 0 AND expires_at > ?
         AND (root_execution_id = ? OR EXISTS (SELECT 1 FROM execution_ids AS child
           WHERE child.execution_id = lease.root_execution_id AND child.tenant_id = lease.tenant_id
             AND child.root_execution_id = ?))`,
    )
    .get(
      ...[tree.tenantId, lease.leaseExecutionId, lease.holderInstanceId, lease.token, now],
      ...[tree.rootExecutionId, tree.rootExecutionId],
    ) !== undefined;

const EpochRow = z.object({ lease_epoch: z.number() });

/** The current token of the tree's root lease; 0 for none. */
function rootTokenOf(database: DatabaseSync, tree: ExecutionTree): number {
  const row = database
    .prepare(
      "SELECT lease_epoch FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  return row === undefined ? 0 : EpochRow.parse(row).lease_epoch;
}

/** Refuses a caller an `Immediate` pause or a hold fenced: the root by its token, a child by the root's. */
function refusedIfFenced(
  database: DatabaseSync,
  tree: ExecutionTree,
  lease: UndoLease,
  fenced: number | null,
): void {
  if (fenced === null) return;
  const isRoot = lease.leaseExecutionId === tree.rootExecutionId;
  if ((isRoot ? lease.token : rootTokenOf(database, tree)) > fenced) return;
  throw pauseFencedOf({
    tenantId: tree.tenantId,
    rootExecutionId: tree.rootExecutionId,
    scopeKey: scopeKeyOf(tree.tenantId, lease.leaseExecutionId),
    leaseExecutionId: lease.leaseExecutionId,
    token: lease.token,
    name: "undo",
  });
}

function savedUndos(
  database: DatabaseSync,
  tree: ExecutionTree,
  undos: readonly TreeUndoMark[],
): void {
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, undos) VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET undos = excluded.undos`,
    )
    .run(tree.tenantId, tree.rootExecutionId, undos.length === 0 ? null : JSON.stringify(undos));
}

/** `beginUndo` on a SQLite file. */
export function begunSqliteUndo(
  connection: SqliteConnection,
  tree: ExecutionTree,
  undo: { readonly lease: UndoLease; readonly request: UndoRequest; readonly now: number },
): BeginUndoAnswer {
  const { lease, request, now } = undo;
  assertTreeUndoByRoot(tree.rootExecutionId, lease, request.scope);
  return connection.transaction(() => {
    const { database } = connection;
    refusedIfErased(database, tree, "beginUndo");
    if (!holdsLease(database, tree, lease, now)) return BeginUndoAnswer.LeaseLost;
    const fence = sqliteUndoFenceOf(database, tree);
    refusedIfFenced(database, tree, lease, fence.fencedThroughToken);
    const { answer, undos } = begunUndoOf(fence, request);
    if (undos !== undefined) savedUndos(database, tree, undos);
    return answer;
  });
}

/** `finishUndo` on a SQLite file. */
export function finishedSqliteUndo(
  connection: SqliteConnection,
  tree: ExecutionTree,
  undo: { readonly lease: UndoLease; readonly undoId: string; readonly now: number },
): boolean {
  const { lease, undoId, now } = undo;
  return connection.transaction(() => {
    const { database } = connection;
    refusedIfErased(database, tree, "finishUndo");
    if (!holdsLease(database, tree, lease, now)) return false;
    const fence = sqliteUndoFenceOf(database, tree);
    refusedIfFenced(database, tree, lease, fence.fencedThroughToken);
    const undos = finishedUndoOf(fence, undoId);
    if (undos !== undefined) savedUndos(database, tree, undos);
    return true;
  });
}
