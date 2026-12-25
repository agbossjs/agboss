import { erasedFencedOf } from "../../app/cancel-fenced.js";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureInProgressError } from "../../core/erasure-errors.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ExecutionIdentity } from "../execution-lease-contract.js";
import { assertForkable, keptTreeKeys, linkedToSource } from "./sqlite-fork-claims.js";
import type { StartKeys } from "../execution-erasure.js";
import type { WrittenTree } from "../erasure-write.js";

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
export function fenceOf(
  database: DatabaseSync,
  tenantId: string,
  root: string,
): z.infer<typeof FenceRow> | undefined {
  const row = database
    .prepare(
      `SELECT owner_id, thread_id, erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tenantId, root);
  return row === undefined ? undefined : FenceRow.parse(row);
}

/**
 * Refuses a late write for a tree (`ErasureInProgressError`) while an unfinished erasure blocks the keys the write names or those
 * its tree was started for: an erasure that already passed the table must not be written behind. Call it in the write's transaction.
 */
export function refusedIfBlocked(
  database: DatabaseSync,
  tree: WrittenTree,
  person?: { readonly ownerId?: string | undefined; readonly threadId?: string | undefined },
): void {
  const { tenantId } = tree;
  const fence = fenceOf(database, tenantId, tree.rootExecutionId);
  const rootKeys = {
    tenantId,
    ownerId: fence?.owner_id ?? undefined,
    threadId: fence?.thread_id ?? undefined,
  };
  if (
    isStartBlocked(database, { tenantId, ownerId: person?.ownerId, threadId: person?.threadId }) ||
    isStartBlocked(database, rootKeys)
  )
    throw new ErasureInProgressError();
}

/** Whether the records on this file say the thread belongs to another owner (no records here, or no such thread: no). */
function isOthersThread(
  database: DatabaseSync,
  tenantId: string,
  threadId: string,
  ownerId: string,
): boolean {
  const table = database
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'thread_owners'")
    .get();
  if (table === undefined) return false;
  const row = database
    .prepare("SELECT owner FROM thread_owners WHERE tenant_id = ? AND thread_id = ?")
    .get(tenantId, threadId);
  return row !== undefined && row.owner !== ownerId;
}

/** Refuses a claim that names another owner's thread. */
function assertOwnThread(database: DatabaseSync, identity: ExecutionIdentity): void {
  const { ownerId, threadId } = identity;
  if (
    ownerId === undefined ||
    threadId === undefined ||
    !isOthersThread(database, identity.tenantId, threadId, ownerId)
  )
    return;
  throw new ExecutionError.ThreadOwnerMismatch({
    message: `Thread "${threadId}" belongs to another owner`,
    details: { thread: threadId },
  });
}

/** Refuses a claim for an erased tree (`ExecutionError.Erased`) or for keys an erasure blocks (`ErasureInProgressError`): the given ones and the root's. */
function assertClaimable(
  database: DatabaseSync,
  identity: ExecutionIdentity,
  root: string,
  fence: ReturnType<typeof fenceOf>,
): void {
  const { tenantId, ownerId, threadId } = identity;
  assertOwnThread(database, identity);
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

const isIdTaken = (database: DatabaseSync, executionId: string): boolean =>
  database
    .prepare("SELECT 1 AS found FROM execution_ids WHERE execution_id = ?")
    .get(executionId) !== undefined;

/** The claim: `true` when the id is new, `ErasureInProgressError` while its keys are blocked, `ExecutionError.Erased` for an erased tree. */
export function claimedWithKeys(database: DatabaseSync, identity: ExecutionIdentity): boolean {
  const root = identity.rootExecutionId ?? identity.executionId;
  const { tenantId, ownerId, threadId } = identity;
  // #1689 re-review: a collected tree is over and holds nothing — no claim under it writes its fence row again
  if (isFenceCollected(database, { tenantId, rootExecutionId: root })) return false;
  assertClaimable(database, identity, root, fenceOf(database, tenantId, root));
  const tree = { tenantId, rootExecutionId: root };
  // an id already taken is nobody's fork: the claim is refused, and the execution that has it keeps its own origin
  const origin = isIdTaken(database, identity.executionId) ? undefined : identity.forkedFrom;
  if (origin !== undefined) assertForkable(database, tree, origin);
  const { changes } = database
    .prepare(
      `INSERT INTO execution_ids (execution_id, tenant_id, root_execution_id) VALUES (?, ?, ?)
       ON CONFLICT (execution_id) DO NOTHING`,
    )
    .run(identity.executionId, tenantId, root);
  // the fence row is born by a claim that carries a key (a child's keys go on its root's row); a tree claimed with
  // none (a thread minted afterwards) has no row unless it is a fork, and is found by `execution_ids` (ADR-0037)
  if (ownerId !== undefined || threadId !== undefined)
    keptTreeKeys(database, { ...tree, ownerId, threadId });
  if (origin !== undefined) linkedToSource(database, tree, origin);
  return Number(changes) === 1;
}
