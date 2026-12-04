import { erasedFencedOf } from "../../app/cancel-fenced.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ExecutionIdentity } from "../execution-lease-contract.js";
import type { StartKeys } from "../execution-erasure.js";

/**
 * The claim of an execution id on a SQLite file (#1471, ADR-0037), in the caller's `BEGIN IMMEDIATE`:
 * refused while an unfinished erasure blocks the keys it is given OR the keys its root's fence row
 * carries (either one), refused for good once the root's fence row says erased, the id kept once with
 * the tree it belongs to, the tree's fence row carrying the owner and thread it was started for.
 */

/** Whether an unfinished erasure blocks a start with these keys: the claim's check. */
export function isStartBlocked(database: DatabaseSync, start: StartKeys): boolean {
  const found = database
    .prepare(
      `SELECT 1 AS found FROM agboss_erasure_blocks WHERE tenant_id = ?
       AND ((kind = 'tenant') OR (kind = 'owner' AND owner_id = ?) OR (kind = 'thread' AND thread_id = ?))
       LIMIT 1`,
    )
    .get(start.tenantId, start.ownerId ?? "\u0000", start.threadId ?? "\u0000");
  return found !== undefined;
}

const FenceRow = z.object({
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  is_erased: z.number(),
});

/** The root's fence row as the claim reads it; `undefined` when the tree has none yet. */
function fenceOf(database: DatabaseSync, tenantId: string, root: string) {
  const row = database
    .prepare(
      `SELECT owner_id, thread_id, erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tenantId, root);
  return row === undefined ? undefined : FenceRow.parse(row);
}

/** Refuses a claim for an erased tree (`ExecutionError.Erased`) or for keys an erasure blocks (`ErasureInProgressError`): the given ones and the root's. */
function assertClaimable(
  database: DatabaseSync,
  identity: ExecutionIdentity,
  root: string,
  fence: ReturnType<typeof fenceOf>,
): void {
  const { tenantId, ownerId, threadId } = identity;
  if (fence?.is_erased === 1)
    throw erasedFencedOf({
      scopeKey: "claim",
      tenantId,
      leaseExecutionId: identity.executionId,
      rootExecutionId: root,
      token: 0,
      name: "claimExecutionId",
    });
  const rootKeys = {
    tenantId,
    ownerId: fence?.owner_id ?? undefined,
    threadId: fence?.thread_id ?? undefined,
  };
  if (
    isStartBlocked(database, { tenantId, ownerId, threadId }) ||
    isStartBlocked(database, rootKeys)
  )
    throw new ErasureInProgressError();
}

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked, `ExecutionError.Erased` for an erased tree. */
export function claimedWithKeys(database: DatabaseSync, identity: ExecutionIdentity): boolean {
  const root = identity.rootExecutionId ?? identity.executionId;
  const { tenantId, ownerId, threadId } = identity;
  assertClaimable(database, identity, root, fenceOf(database, tenantId, root));
  const { changes } = database
    .prepare(
      `INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES (?, ?, ?)
       ON CONFLICT (execution_id) DO NOTHING`,
    )
    .run(identity.executionId, tenantId, root);
  // a root's fence row is born with its id (ADR-0037, decision 1), keys or none; a child's keys go on its root's row
  if (root === identity.executionId || ownerId !== undefined || threadId !== undefined)
    database
      .prepare(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
           owner_id = COALESCE(agboss_tree_fences.owner_id, excluded.owner_id),
           thread_id = COALESCE(agboss_tree_fences.thread_id, excluded.thread_id)`,
      )
      .run(tenantId, root, ownerId ?? null, threadId ?? null);
  return Number(changes) === 1;
}
