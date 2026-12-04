import { ErasureInProgressError } from "../../core/erasure-errors.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ExecutionIdentity } from "../execution-lease-contract.js";
import type { StartKeys } from "../execution-erasure.js";

/**
 * The claim of an execution id on a SQLite file (#1471, ADR-0037), in the caller's `BEGIN IMMEDIATE`:
 * refused while an unfinished erasure blocks the start's keys, the id kept once, the tree's fence row
 * carrying the owner and thread it was started for.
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

const FenceKeys = z.object({ owner_id: z.string().nullable(), thread_id: z.string().nullable() });

/** The keys a claim carries; a child's missing ones are its root's, from the root's fence row. */
function keysOf(database: DatabaseSync, identity: ExecutionIdentity): StartKeys {
  const root = identity.rootExecutionId ?? identity.executionId;
  const given = {
    tenantId: identity.tenantId,
    ownerId: identity.ownerId,
    threadId: identity.threadId,
  };
  if (root === identity.executionId) return given;
  const fence = FenceKeys.safeParse(
    database
      .prepare(
        "SELECT owner_id, thread_id FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
      )
      .get(identity.tenantId, root),
  );
  return {
    ...given,
    ownerId: given.ownerId ?? fence.data?.owner_id ?? undefined,
    threadId: given.threadId ?? fence.data?.thread_id ?? undefined,
  };
}

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked. */
export function claimedWithKeys(database: DatabaseSync, identity: ExecutionIdentity): boolean {
  const keys = keysOf(database, identity);
  if (isStartBlocked(database, keys)) throw new ErasureInProgressError();
  const { changes } = database
    .prepare(
      `INSERT INTO execution_ids (execution_id, tenant_id) VALUES (?, ?)
       ON CONFLICT (execution_id) DO NOTHING`,
    )
    .run(identity.executionId, identity.tenantId);
  if (keys.ownerId !== undefined || keys.threadId !== undefined)
    database
      .prepare(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
           owner_id = COALESCE(agboss_tree_fences.owner_id, excluded.owner_id),
           thread_id = COALESCE(agboss_tree_fences.thread_id, excluded.thread_id)`,
      )
      .run(
        identity.tenantId,
        identity.rootExecutionId ?? identity.executionId,
        keys.ownerId ?? null,
        keys.threadId ?? null,
      );
  return Number(changes) === 1;
}
