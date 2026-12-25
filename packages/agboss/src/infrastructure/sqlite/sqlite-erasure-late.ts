import type { DatabaseSync } from "node:sqlite";
import { COLLECTED } from "../fence-mark.js";
import { erasedWriteOf, type WrittenTree } from "../erasure-write.js";
import type { AnswerArgs } from "../execution-record.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";

const isErased = (database: DatabaseSync, tree: WrittenTree): boolean => {
  const found = database
    .prepare(
      "SELECT erased_at FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  return found !== undefined && found.erased_at !== null;
};

/**
 * Refuses `writer`'s write when the tree's fence row says it was erased; call it first in the write's transaction. The read
 * locks nothing itself: `BEGIN IMMEDIATE` holds the file's one write lock, so no `markErased` runs beside it. A database with
 * row locks seeds the row and locks it by its key first (`ExecutionRecordRepository.createThread`).
 */
export function refusedIfErased(database: DatabaseSync, tree: WrittenTree, writer: string): void {
  if (isErased(database, tree)) throw erasedWriteOf(tree, writer);
}

/** Whether the tree was erased, or is being or was collected: what `refusedIfGone` refuses. Call it in the write's transaction. */
export function isGone(database: DatabaseSync, tree: WrittenTree): boolean {
  if (isErased(database, tree)) return true;
  const collecting = database
    .prepare(
      `SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ?
       AND fence_collected >= ${String(COLLECTED)}`,
    )
    .get(tree.rootExecutionId, tree.tenantId);
  return collecting !== undefined;
}

/**
 * Refuses `writer`'s payload write when the tree was erased — or (#1689 re-review) is being or was collected: its id row
 * says so before the stores are asked whether they hold its data, so a late write never lands unseen behind that answer.
 * Call it first in the write's transaction.
 */
export function refusedIfGone(database: DatabaseSync, tree: WrittenTree, writer: string): void {
  if (isGone(database, tree)) throw erasedWriteOf(tree, writer);
}

/**
 * A pause answer written in the transaction that reads its tree's marks (#1689 re-review): refused once the tree is erased
 * or being collected. The Turn store writes before its promise is handed back, so the write is inside.
 */
export async function answeredUnlessGone(
  connection: SqliteConnection,
  [tenantId, rootExecutionId]: AnswerArgs,
  write: () => Promise<void>,
): Promise<void> {
  await connection.serve(() =>
    connection.transaction(() => {
      refusedIfGone(connection.database, { tenantId, rootExecutionId }, "savePauseAnswer");
      return write();
    }),
  );
}
