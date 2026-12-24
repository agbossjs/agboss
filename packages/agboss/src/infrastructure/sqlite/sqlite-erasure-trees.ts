import type { DatabaseSync } from "node:sqlite";
import { COLLECTED } from "../fence-mark.js";
import { z } from "zod";
import { readStoredRow } from "../../core/stored-json.js";
import { TreeGone } from "../tree-gone.js";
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

/** The SQL and parameters that list the trees of a scope: its fence rows, and for a tenant the roots no fence row names. */
function sourceOf(scope: ErasureScope): { readonly sql: string; readonly parameters: string[] } {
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
  const fences = `SELECT tenant_id, root_execution_id, owner_id, thread_id,
         cancel_requested_at IS NOT NULL AS is_cancelled, erased_at IS NOT NULL AS is_erased
       FROM agboss_tree_fences WHERE tenant_id = ? AND ${column}`;
  // a tenant's trees are also the roots of `execution_ids` that no fence row names: a claim carried no key (its
  // thread was minted afterwards, and the crash came before the claim that names it), so nothing else knows them
  const unkeyed = `SELECT e.tenant_id, e.root_execution_id, NULL AS owner_id, NULL AS thread_id,
         0 AS is_cancelled, 0 AS is_erased
       FROM execution_ids e WHERE e.tenant_id = ? AND NOT EXISTS (
         SELECT 1 FROM agboss_tree_fences f
         WHERE f.tenant_id = e.tenant_id AND f.root_execution_id = e.root_execution_id)
       AND ${NOT_COLLECTED}
       GROUP BY e.tenant_id, e.root_execution_id`;
  return scope.kind === ErasureKind.Tenant
    ? {
        sql: `${fences} UNION ALL ${unkeyed}`,
        parameters: [scope.tenantId, ...key, scope.tenantId],
      }
    : { sql: fences, parameters: [scope.tenantId, ...key] };
}

/** One page of the trees whose fence rows carry the scope's keys. */
export function scopedTrees(
  database: DatabaseSync,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): ScopedTreePage {
  const source = sourceOf(scope);
  const rows = database
    .prepare(
      `SELECT * FROM (${source.sql}) WHERE root_execution_id > ? ORDER BY root_execution_id LIMIT ?`,
    )
    .all(...source.parameters, page.after ?? "", page.limit + 1)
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

/**
 * `erased_at` on the tree's fence row (once) and its free text cleared: the pause's reason, the pending directive (#1529)
 * and the framework's hold (#1604: its reason, build and instants; `hold_epoch` and the fence stay, they only rise).
 */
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
  // #1689 review: a collected tree holds nothing, and no fence row is written for it again
  if (isFenceCollected(database, tree)) return false;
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
         external_pause_reason = NULL, pending_steer = NULL,
         hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL`,
    )
    .run(tree.tenantId, tree.rootExecutionId, now, tree.ownerId ?? null, tree.threadId ?? null);
  return !was;
}

/**
 * What the GC of ended trees leaves of a tree on a SQLite file (#1689 review), on the lease key's own `execution_ids` row —
 * which is never removed: `ended_token`, the last token of the lease the sweep removed, and `fence_collected`, set when the
 * tree's fence row went too. A tree with `ended_token` and no lease row is never taken again (no token restarts at 1 for a
 * zombie of an old token to write under); a collected tree is never listed again as a tree no key names, and no mark, steer
 * or erasure writes a fence row for it again. All of it runs in the caller's transaction.
 */

interface LeaseKey {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/**
 * The lease's last token kept on its id's row, before the lease row goes; `false` when the id was never claimed in this
 * tenant — the lease row must then stay, for nothing else would refuse a take of it.
 */
export function markedLeaseEnded(database: DatabaseSync, lease: LeaseKey): boolean {
  const { changes } = database
    .prepare(
      `UPDATE execution_ids SET ended_token = (SELECT l.lease_epoch FROM execution_leases l
         WHERE l.tenant_id = execution_ids.tenant_id AND l.root_execution_id = execution_ids.execution_id)
       WHERE execution_id = ? AND tenant_id = ?`,
    )
    .run(lease.rootExecutionId, lease.tenantId);
  return Number(changes) === 1;
}

/** A released lease kept for good by its holder (#520, `RETIRED`): never acquired again. */
const RETIRED = 3;

/**
 * Whether `acquire` refuses the key: its stored lease still held (`expires_at > now`, #534) or retired (#520) — or, with
 * no lease row, a lease the sweep removed (#1689 review): a collected tree is never taken again, no token restarts at 1.
 */
export const isTakeRefused = (
  database: DatabaseSync,
  lease: LeaseKey,
  stored: { readonly released: number; readonly expires_at: number } | undefined,
  now: number,
): boolean =>
  stored === undefined
    ? isLeaseEnded(database, lease)
    : stored.released === RETIRED || (stored.released === 0 && stored.expires_at > now);

/**
 * Whether the sweep removed the lease of this key, or the fence row of the tree it belongs to: a take of it is refused for
 * good. The second is a child's: one that never had a lease left no token of its own, and its tree's marks are gone.
 */
export const isLeaseEnded = (database: DatabaseSync, lease: LeaseKey): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM execution_ids e WHERE e.execution_id = ? AND e.tenant_id = ?
       AND (e.ended_token IS NOT NULL OR (NOT (${NOT_COLLECTED}) AND NOT EXISTS (
         SELECT 1 FROM agboss_tree_fences f
         WHERE f.tenant_id = e.tenant_id AND f.root_execution_id = e.root_execution_id)))`,
    )
    .get(lease.rootExecutionId, lease.tenantId) !== undefined;

/**
 * The tree's fence row is being collected (#1689 re-review), said on its root's id row before the stores are asked: from
 * then on a payload write of the tree is refused (`refusedIfGone`), so nothing lands between the stores' "holds nothing"
 * and the removal. The mark answered is the sweep's own (#1689 security review; `markAfter` of `fence-mark.ts`, in SQL): a sweep that overlaps another overwrites it, so the
 * first neither removes the row nor lifts the mark the second set. A crashed sweep's mark is taken over by the next.
 */
export function markFenceCollected(database: DatabaseSync, tree: LeaseKey, now: number): number {
  const row = database
    .prepare(
      `UPDATE execution_ids SET fence_collected = MAX(?, ABS(COALESCE(fence_collected, 0)) + 1)
       WHERE execution_id = ? AND tenant_id = ? RETURNING fence_collected`,
    )
    .get(now, tree.rootExecutionId, tree.tenantId);
  // a root that was never claimed has no row to mark: no mark is its own, so its fence row stays
  return Number(row?.fence_collected ?? -1);
}

/** The fence row went: the tree is collected for good, by no sweep's mark (`COLLECTED`). */
export function settleFenceCollected(database: DatabaseSync, tree: LeaseKey): void {
  database
    .prepare(
      "UPDATE execution_ids SET fence_collected = ? WHERE execution_id = ? AND tenant_id = ?",
    )
    .run(COLLECTED, tree.rootExecutionId, tree.tenantId);
}

/** Whether the tree is still marked by this sweep's `mark`: no other sweep took the collection over or called it off. */
export const isMarkedBy = (database: DatabaseSync, tree: LeaseKey, mark: number): boolean =>
  database
    .prepare(
      "SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ? AND fence_collected = ?",
    )
    .get(tree.rootExecutionId, tree.tenantId, mark) !== undefined;

/**
 * The collection called off (a store still holds the tree's data, or the row changed): its writes are taken again — only
 * while the mark is this sweep's own and the fence row is still there, so a tree another sweep collected stays collected.
 */
export function unmarkFenceCollected(database: DatabaseSync, tree: LeaseKey, mark: number): void {
  database
    .prepare(
      `UPDATE execution_ids SET fence_collected = -fence_collected WHERE execution_id = ? AND tenant_id = ? AND fence_collected = ?
       AND EXISTS (SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = ? AND f.root_execution_id = ?)`,
    )
    .run(tree.rootExecutionId, tree.tenantId, mark, tree.tenantId, tree.rootExecutionId);
}

/** Whether the tree is being or was collected: a payload write of it is refused. */
export const isCollecting = (database: DatabaseSync, tree: LeaseKey): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ?
       AND fence_collected >= ${String(COLLECTED)}`,
    )
    .get(tree.rootExecutionId, tree.tenantId) !== undefined;

/** Whether the tree's fence row was collected — marked and gone: no mark, claim, hold or erasure writes one again. */
export const isFenceCollected = (database: DatabaseSync, tree: LeaseKey): boolean =>
  isCollecting(database, tree) &&
  database
    .prepare(
      "SELECT 1 AS found FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId) === undefined;

const GoneRow = z.object({ is_erased: z.number(), is_fenced: z.number(), is_marked: z.number() });

/** Whether the execution's tree takes no payload write any more: the marks `refusedIfGone` reads, by any id of the tree. */
export function treeGoneIn(
  database: DatabaseSync,
  { tenantId, executionId }: { readonly tenantId: string; readonly executionId: string },
): TreeGone | undefined {
  const row = database
    .prepare(
      `SELECT f.erased_at IS NOT NULL AS is_erased, f.root_execution_id IS NOT NULL AS is_fenced,
         COALESCE(r.fence_collected >= ${String(COLLECTED)}, 0) AS is_marked
       FROM (SELECT ? AS tenant_id, COALESCE((SELECT root_execution_id FROM execution_ids
         WHERE execution_id = ? AND tenant_id = ?), ?) AS root) t
       LEFT JOIN execution_ids r ON r.execution_id = t.root AND r.tenant_id = t.tenant_id
       LEFT JOIN agboss_tree_fences f ON f.tenant_id = t.tenant_id AND f.root_execution_id = t.root`,
    )
    .get(tenantId, executionId, tenantId, executionId);
  const found = readStoredRow({ what: "tree marks", row, schema: GoneRow });
  if (found.is_erased === 1) return TreeGone.Erased;
  if (found.is_marked === 0) return undefined;
  return found.is_fenced === 1 ? TreeGone.Collecting : TreeGone.Collected;
}

/** `e` an `execution_ids` row (a root's or a child's): its tree's fence row was not collected (what a listing of unkeyed trees keeps). */
export const NOT_COLLECTED = `NOT EXISTS (SELECT 1 FROM execution_ids c WHERE c.execution_id = e.root_execution_id
  AND c.tenant_id = e.tenant_id AND c.fence_collected >= ${String(COLLECTED)})`;
