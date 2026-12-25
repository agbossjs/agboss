import { pauseFencedOf } from "../app/cancel-fenced.js";
import { scopeKeyOf } from "../app/lease-lost.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import {
  assertTreeUndoByRoot,
  BeginUndoAnswer,
  begunUndoOf,
  finishedUndoOf,
  undoMarksOf,
  type UndoFence,
  type UndoLease,
  type UndoRequest,
} from "./execution-undo.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";

/** The undos on the in-memory fence row (`execution-undo.ts`): each call one synchronous step. */

/** What of a fence row decides about an undo and a stop. */
export const undoFenceOf = (row: TreeFenceRow | undefined): UndoFence => ({
  undos: row?.undos ?? [],
  isHeldStop: row?.isHeldStop === true,
  isStopped: row?.stopMode !== undefined,
  isCancelled: row?.cancelRequestedAt !== undefined,
  isHeld: row?.hold?.liftAt === null,
});

/** The undos and the held stop of the tree's row, as `markedOf` names them. */
export const undoMarksIn = (
  database: InMemoryDatabase,
  { tenantId, rootExecutionId }: ExecutionTree,
): ReturnType<typeof undoMarksOf> =>
  undoMarksOf(undoFenceOf(database.treeFences.get(treeKeyOf(tenantId, rootExecutionId))));

/** Whether the lease is live, the caller's own and one of the tree. */
function holdsLease(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  lease: UndoLease,
  now: Date,
): boolean {
  const { leaseExecutionId } = lease;
  const row = database.executionLeases.get(treeKeyOf(tree.tenantId, leaseExecutionId));
  if (row === undefined || row.released || row.lease.expiresAt <= now) return false;
  if (row.lease.token !== lease.token || row.lease.holderInstanceId !== lease.holderInstanceId)
    return false;
  return (
    leaseExecutionId === tree.rootExecutionId ||
    database.executionIds.get(leaseExecutionId) === tree.rootExecutionId
  );
}

/** Refuses a caller an `Immediate` pause or a hold fenced: the root by its token, a child by the root's. */
function refusedIfFenced(database: InMemoryDatabase, tree: ExecutionTree, lease: UndoLease): void {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const fenced = database.treeFences.get(key)?.fencedThroughToken;
  if (fenced === undefined) return;
  const token =
    lease.leaseExecutionId === tree.rootExecutionId
      ? lease.token
      : (database.executionLeases.get(key)?.lease.token ?? 0);
  if (token <= fenced)
    throw pauseFencedOf({
      tenantId: tree.tenantId,
      rootExecutionId: tree.rootExecutionId,
      scopeKey: scopeKeyOf(tree.tenantId, lease.leaseExecutionId),
      leaseExecutionId: lease.leaseExecutionId,
      token: lease.token,
      name: "undo",
    });
}

/** `beginUndo` in memory. */
export function begunInMemoryUndo(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  undo: { readonly lease: UndoLease; readonly request: UndoRequest; readonly now: Date },
): BeginUndoAnswer {
  const { lease, request, now } = undo;
  assertTreeUndoByRoot(tree.rootExecutionId, lease, request.scope);
  refusedIfErasedInMemory(database, tree, "beginUndo");
  if (!holdsLease(database, tree, lease, now)) return BeginUndoAnswer.LeaseLost;
  refusedIfFenced(database, tree, lease);
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const row = database.treeFences.get(key);
  const { answer, undos } = begunUndoOf(undoFenceOf(row), request);
  if (undos !== undefined) database.treeFences.set(key, { ...row, undos });
  return answer;
}

/** `finishUndo` in memory. */
export function finishedInMemoryUndo(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  undo: { readonly lease: UndoLease; readonly undoId: string; readonly now: Date },
): boolean {
  const { lease, undoId, now } = undo;
  refusedIfErasedInMemory(database, tree, "finishUndo");
  if (!holdsLease(database, tree, lease, now)) return false;
  refusedIfFenced(database, tree, lease);
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const row = database.treeFences.get(key);
  const undos = finishedUndoOf(undoFenceOf(row), undoId);
  if (undos !== undefined) database.treeFences.set(key, { ...row, undos });
  return true;
}
