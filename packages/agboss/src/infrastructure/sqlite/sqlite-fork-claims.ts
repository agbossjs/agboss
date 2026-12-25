import type { DatabaseSync } from "node:sqlite";
import { erasedFencedOf } from "../../app/cancel-fenced.js";
import { ErasureInProgressError, ForkSourceGoneError } from "../../core/erasure-errors.js";
import type { ForkOrigin, ScopedTreePage } from "../execution-erasure.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import { fenceOf, isStartBlocked } from "./sqlite-erasure-claim.js";
import { isFenceCollected, pageOfTrees } from "./sqlite-erasure-trees.js";

/**
 * A live fork's link to its source on a SQLite file (#1621): checked and written in the claim's own `BEGIN IMMEDIATE`, so an
 * erasure of the source either refuses the fork or finds it, and the GC of fence rows either leaves the source's row or took
 * it before the claim, which is then refused.
 */

/** Whether the id is a root claimed in this tenant, and its fence row was not collected. */
const isKnownRoot = (database: DatabaseSync, source: ExecutionTree): boolean =>
  database
    .prepare(
      "SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ? AND root_execution_id = execution_id",
    )
    .get(source.rootExecutionId, source.tenantId) !== undefined &&
  !isFenceCollected(database, source);

/** Refuses the claim of a fork whose source an erasure blocks, is erased, or is not known here any more. */
export function assertForkable(
  database: DatabaseSync,
  fork: ExecutionTree,
  origin: ForkOrigin,
): void {
  const { tenantId } = fork;
  const source = { tenantId, rootExecutionId: origin.rootExecutionId };
  if (!isKnownRoot(database, source)) throw new ForkSourceGoneError();
  const fence = fenceOf(database, tenantId, origin.rootExecutionId);
  if (fence?.is_erased === 1)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: fork.rootExecutionId,
      rootExecutionId: origin.rootExecutionId,
      token: 0,
      name: "claimExecutionId",
    });
  const { ownerId, threadId } = origin;
  if (
    isStartBlocked(database, { tenantId, ownerId, threadId }) ||
    isStartBlocked(database, {
      tenantId,
      ownerId: fence?.owner_id ?? undefined,
      threadId: fence?.thread_id ?? undefined,
    })
  )
    throw new ErasureInProgressError();
}

/** The fork's row names its source, whatever keys it has; the source's row gets the keys the claim knows it by where it has none. */
export function linkedToSource(
  database: DatabaseSync,
  fork: ExecutionTree,
  origin: ForkOrigin,
): void {
  const { tenantId, rootExecutionId } = fork;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, forked_from) VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET forked_from = excluded.forked_from`,
    )
    .run(tenantId, rootExecutionId, origin.rootExecutionId);
  if (origin.ownerId !== undefined || origin.threadId !== undefined)
    keptTreeKeys(database, { tenantId, ...origin });
}

/** The owner and thread kept on the tree's fence row beside any it has. */
export function keptTreeKeys(database: DatabaseSync, tree: ExecutionTree & ForkOrigin): void {
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         owner_id = COALESCE(agboss_tree_fences.owner_id, excluded.owner_id),
         thread_id = COALESCE(agboss_tree_fences.thread_id, excluded.thread_id)`,
    )
    .run(tree.tenantId, tree.rootExecutionId, tree.ownerId ?? null, tree.threadId ?? null);
}

/** A page of the live forks of a tree, by its index `agboss_tree_fences_forked_from`. */
export const forksIn = (
  database: DatabaseSync,
  source: ExecutionTree,
  page: { readonly after?: string | undefined; readonly limit: number },
): ScopedTreePage =>
  pageOfTrees(
    database,
    {
      sql: `SELECT tenant_id, root_execution_id, owner_id, thread_id,
          cancel_requested_at IS NOT NULL AS is_cancelled, erased_at IS NOT NULL AS is_erased
        FROM agboss_tree_fences WHERE tenant_id = ? AND forked_from = ?`,
      parameters: [source.tenantId, source.rootExecutionId],
    },
    page,
  );
