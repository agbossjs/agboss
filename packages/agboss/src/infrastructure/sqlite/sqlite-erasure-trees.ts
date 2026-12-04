import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  ErasureKind,
  type ErasureScope,
  type ScopedTree,
  type ScopedTreePage,
} from "../execution-erasure.js";

/** The trees a scope reaches and their `erased_at` on a SQLite file (#1471, ADR-0037), in the caller's transaction. */

const TreeRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  is_cancelled: z.number(),
  is_erased: z.number(),
});

/** One page of the trees whose fence rows carry the scope's keys. */
export function scopedTrees(
  database: DatabaseSync,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): ScopedTreePage {
  const column =
    scope.kind === ErasureKind.Owner
      ? "owner_id = ?"
      : scope.kind === ErasureKind.Thread
        ? "thread_id = ?"
        : "1 = 1";
  const key =
    scope.kind === ErasureKind.Owner
      ? [scope.ownerId]
      : scope.kind === ErasureKind.Thread
        ? [scope.threadId]
        : [];
  const rows = database
    .prepare(
      `SELECT tenant_id, root_execution_id, owner_id, thread_id,
         cancel_requested_at IS NOT NULL AS is_cancelled, erased_at IS NOT NULL AS is_erased
       FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} AND root_execution_id > ?
       ORDER BY root_execution_id LIMIT ?`,
    )
    .all(scope.tenantId, ...key, page.after ?? "", page.limit + 1)
    .map((row) => TreeRow.parse(row));
  const shown = rows.slice(0, page.limit);
  const items: ScopedTree[] = shown.map((row) => ({
    tenantId: row.tenant_id,
    rootExecutionId: row.root_execution_id,
    ...(row.owner_id === null ? {} : { ownerId: row.owner_id }),
    ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
    isCancelRequested: row.is_cancelled === 1,
    isErased: row.is_erased === 1,
  }));
  const last = shown.at(-1);
  return rows.length > page.limit && last !== undefined
    ? { items, next: last.root_execution_id }
    : { items };
}

/** `erased_at` on the tree's fence row (once) and its free-text pause reason cleared. */
export function markedErased(
  database: DatabaseSync,
  tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
  now: number,
): boolean {
  const was =
    database
      .prepare(
        "SELECT 1 AS found FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL",
      )
      .get(tree.tenantId, tree.rootExecutionId) !== undefined;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at, owner_id, thread_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         erased_at = COALESCE(agboss_tree_fences.erased_at, excluded.erased_at),
         owner_id = COALESCE(agboss_tree_fences.owner_id, excluded.owner_id),
         thread_id = COALESCE(agboss_tree_fences.thread_id, excluded.thread_id),
         external_pause_reason = NULL`,
    )
    .run(tree.tenantId, tree.rootExecutionId, now, tree.ownerId ?? null, tree.threadId ?? null);
  return !was;
}
