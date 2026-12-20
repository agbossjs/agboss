import type { DatabaseSync } from "node:sqlite";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import { z } from "zod";
import { sqliteStatusLog } from "../../turns/index.js";
import type { ExecutionTree } from "../execution-tree.repository.js";
import type {
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
} from "../execution-steer.js";
import {
  assertSteerable,
  claimedSteerOf,
  pendingSteerOfJson,
  steerStatusRowOf,
  supersededOf,
} from "../steer-rows.js";
import { isStartBlocked } from "./sqlite-erasure-claim.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";

/**
 * A tree's pending directive on a SQLite file (#1529): the column `pending_steer` of its row of
 * `agboss_tree_fences`, as JSON with no actor. Each operation runs in the caller's `BEGIN IMMEDIATE`, so
 * a steer's checks, its write and its status-history row are one transaction, and a claim is a
 * compare-and-set no other instance on the file can split. Loaded with the first steer.
 */

const FenceRow = z.object({
  is_erased: z.number(),
  is_cancelled: z.number(),
  is_stopped: z.number(),
  is_held: z.number(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  pending_steer: z.string().nullable(),
});

/** The tree's fence row as a steer reads it; `undefined` when it has none. */
function fenceOf(database: DatabaseSync, tree: ExecutionTree) {
  const row = database
    .prepare(
      `SELECT erased_at IS NOT NULL AS is_erased, cancel_requested_at IS NOT NULL AS is_cancelled,
         stop_mode IS NOT NULL AS is_stopped, hold_reason IS NOT NULL AS is_held, owner_id, thread_id,
         pending_steer
       FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  return row === undefined ? undefined : FenceRow.parse(row);
}

/** The row's directive. */
export function sqliteSteerOf(
  database: DatabaseSync,
  tree: ExecutionTree,
): PendingSteer | undefined {
  return pendingSteerOfJson(fenceOf(database, tree)?.pending_steer ?? null, tree);
}

/** Writes `steer` (or `NULL`) on the tree's row, creating a seed row when it has none. */
function written(database: DatabaseSync, tree: ExecutionTree, steer: PendingSteer | null): void {
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, pending_steer) VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET pending_steer = excluded.pending_steer`,
    )
    .run(tree.tenantId, tree.rootExecutionId, steer === null ? null : JSON.stringify(steer));
}

/**
 * The owner and thread the steer names, kept on the tree's row where it has none (a seed row the steer
 * makes): an erasure by owner or thread finds the tree by them, so its directive never outlives it.
 */
function keyed(database: DatabaseSync, tree: ExecutionTree, recording: SteerRecording): void {
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id) VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         owner_id = COALESCE(agboss_tree_fences.owner_id, excluded.owner_id),
         thread_id = COALESCE(agboss_tree_fences.thread_id, excluded.thread_id)`,
    )
    .run(
      tree.tenantId,
      tree.rootExecutionId,
      recording.ownerId ?? null,
      recording.transition.threadId,
    );
}

/** `recordSteer` in the caller's transaction, its history row at `now` (ms). */
export function recordedSqliteSteer(
  database: DatabaseSync,
  tree: ExecutionTree,
  recording: SteerRecording,
  now: number,
): SteerRecorded {
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isFenceCollected(database, tree)) return { superseded: undefined };
  const row = fenceOf(database, tree);
  const facts =
    row === undefined
      ? undefined
      : {
          isErased: row.is_erased === 1,
          isCancelRequested: row.is_cancelled === 1,
          isStopRequested: row.is_stopped === 1,
          isHeld: row.is_held === 1,
          ownerId: row.owner_id ?? undefined,
          threadId: row.thread_id ?? undefined,
        };
  assertSteerable(tree, recording, facts, (keys) => isStartBlocked(database, keys));
  const stored = pendingSteerOfJson(row?.pending_steer ?? null, tree);
  keyed(database, tree, recording);
  written(database, tree, { ...recording.steer });
  const log = sqliteStatusLog(database);
  log.appended(steerStatusRowOf(log, recording.transition), new Date(now));
  return { superseded: supersededOf(stored) };
}

/** `claimSteer` in the caller's transaction. */
export function claimedSqliteSteer(
  database: DatabaseSync,
  tree: ExecutionTree,
  steerId: string,
  claimKey: string,
): SteerClaim | undefined {
  const claim = claimedSteerOf(sqliteSteerOf(database, tree), steerId, claimKey);
  if (claim?.isFirst === true) written(database, tree, claim.steer);
  return claim;
}

/** `clearSteer` in the caller's transaction. */
export function clearedSqliteSteer(
  database: DatabaseSync,
  tree: ExecutionTree,
  steerId: string,
): PendingSteer | undefined {
  // an erased tree's row takes no write but markErased's (#1604)
  refusedIfErased(database, tree, "clearSteer");
  const stored = sqliteSteerOf(database, tree);
  if (stored?.steerId !== steerId) return undefined;
  written(database, tree, null);
  return stored;
}
