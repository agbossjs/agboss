import type { DatabaseSync } from "node:sqlite";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import { erasedWriteOf } from "../erasure-write.js";
import { z } from "zod";
import { sqliteStatusLog, type NewStatusTransition } from "../../turns/index.js";
import {
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HoldActionPlan,
} from "../execution-hold.js";
import { pauseMarksOf } from "./sqlite-pause.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";

/**
 * The framework's hold (#1458) on a SQLite file (#1458, ADR-0040): the columns `hold_reason`, `hold_build`,
 * `held_at`, `lift_at` and `hold_epoch` of the tree's row of `agboss_tree_fences`, written inside one
 * `BEGIN IMMEDIATE` with the raised `fenced_through_token` and the thread's history row. A hold is
 * raised while `hold_reason IS NULL`; `hold_epoch` only ever rises.
 */

interface Tree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The upsert of `raisedHold` leaves a hold on the row: its read finding none is a bug in the SQL, never a state. */
// Stryker disable next-line BlockStatement: never called while the upsert holds
function notOnItsRow(): never {
  // Stryker disable next-line StringLiteral: the text of an error that is never thrown
  const text = "the hold just raised is not on its fence row";
  // Stryker disable next-line CallExpression: the throw of an error that is never thrown
  throw new Error(text);
}

/** Raises the hold in the caller's transaction (see `ExecutionLeaseRepository.raiseFrameworkHold`). */
function raisedHold(
  database: DatabaseSync,
  tree: Tree,
  raise: {
    readonly request: FrameworkHoldRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
  },
): FrameworkHold {
  // an erased tree takes no hold and no history row (#1604)
  refusedIfErased(database, tree, "raiseFrameworkHold");
  // #1689 re-review: a collected tree is over: no hold writes its fence row again (at epoch 1, its fence lost)
  if (isFenceCollected(database, tree)) throw erasedWriteOf(tree, "raiseFrameworkHold");
  const wasHeld = pauseMarksOf(database, tree).hold !== undefined;
  const lease = database
    .prepare(
      "SELECT lease_epoch FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  const rootToken =
    lease === undefined ? 0 : z.object({ lease_epoch: z.number() }).parse(lease).lease_epoch;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_reason, hold_build,
         held_at, hold_action_at, lift_at, hold_epoch, fenced_through_token)
       VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         hold_build = CASE WHEN agboss_tree_fences.hold_reason IS NULL THEN excluded.hold_build
           ELSE agboss_tree_fences.hold_build END,
         held_at = CASE WHEN agboss_tree_fences.hold_reason IS NULL THEN excluded.held_at
           ELSE agboss_tree_fences.held_at END,
         hold_action_at = CASE WHEN agboss_tree_fences.hold_reason IS NULL THEN excluded.hold_action_at
           ELSE agboss_tree_fences.hold_action_at END,
         lift_at = CASE WHEN agboss_tree_fences.hold_reason IS NULL THEN NULL
           ELSE agboss_tree_fences.lift_at END,
         hold_epoch = CASE WHEN agboss_tree_fences.hold_reason IS NULL
           THEN agboss_tree_fences.hold_epoch + 1 ELSE agboss_tree_fences.hold_epoch END,
         hold_reason = COALESCE(agboss_tree_fences.hold_reason, excluded.hold_reason),
         fenced_through_token = MAX(COALESCE(agboss_tree_fences.fenced_through_token, 0),
           excluded.fenced_through_token)`,
    )
    .run(
      ...[tree.tenantId, tree.rootExecutionId, raise.request.reason],
      ...[raise.request.heldByBuildId ?? null, raise.now, raise.now, rootToken],
    );
  if (!wasHeld && raise.transition !== undefined)
    sqliteStatusLog(database).appended(raise.transition, new Date(raise.now));
  return pauseMarksOf(database, tree).hold ?? notOnItsRow();
}

/** `raisedHold` in a `BEGIN IMMEDIATE` of its own. */
export function raisedHoldOn(
  connection: SqliteConnection,
  tree: Tree,
  raise: {
    readonly request: FrameworkHoldRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
  },
): FrameworkHold {
  return connection.transaction(() => raisedHold(connection.database, tree, raise));
}

/** The tree's hold, when it is the one of `holdEpoch`; any when none is named. Read inside the caller's transaction. */
function holdOf(
  database: SqliteConnection["database"],
  tree: Tree,
  holdEpoch: number | undefined,
): FrameworkHold | undefined {
  const { hold } = pauseMarksOf(database, tree);
  return holdEpoch === undefined || hold?.holdEpoch === holdEpoch ? hold : undefined;
}

/** Latches the lift's start in a `BEGIN IMMEDIATE` of its own: `lift_at = COALESCE(lift_at, now)`, once. */
export function latchedHoldLiftOn(
  connection: SqliteConnection,
  tree: Tree,
  now: number,
  holdEpoch?: number,
): FrameworkHold | undefined {
  return connection.transaction(() => {
    const { database } = connection;
    refusedIfErased(database, tree, "latchHoldLift");
    if (holdOf(database, tree, holdEpoch) === undefined) return undefined;
    database
      .prepare(
        `UPDATE agboss_tree_fences SET lift_at = COALESCE(lift_at, ?)
         WHERE tenant_id = ? AND root_execution_id = ? AND hold_reason IS NOT NULL`,
      )
      .run(now, tree.tenantId, tree.rootExecutionId);
    return pauseMarksOf(database, tree).hold;
  });
}

/** `clearedHold` in a `BEGIN IMMEDIATE` of its own: the hold removed, its history row written once. */
export function clearedHoldOn(
  connection: SqliteConnection,
  tree: Tree,
  clear: {
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
    readonly holdEpoch?: number | undefined;
  },
): void {
  connection.transaction(() => {
    const { database } = connection;
    refusedIfErased(database, tree, "clearFrameworkHold");
    if (holdOf(database, tree, clear.holdEpoch) === undefined) return;
    database
      .prepare(
        `UPDATE agboss_tree_fences SET hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL,
           hold_action_at = NULL
         WHERE tenant_id = ? AND root_execution_id = ?`,
      )
      .run(tree.tenantId, tree.rootExecutionId);
    if (clear.transition !== undefined)
      sqliteStatusLog(database).appended(clear.transition, new Date(clear.now));
  });
}

/** Keeps when the hold's policy acts next (#786), for the hold of that epoch while no lift of it began: one statement. */
export function plannedHoldActionOn(
  connection: SqliteConnection,
  tree: Tree,
  plan: HoldActionPlan,
): void {
  connection.transaction(() => {
    connection.database
      .prepare(
        `UPDATE agboss_tree_fences SET hold_action_at = ?
         WHERE tenant_id = ? AND root_execution_id = ?
           AND hold_reason IS NOT NULL AND lift_at IS NULL AND hold_epoch = ?`,
      )
      .run(plan.at, tree.tenantId, tree.rootExecutionId, plan.holdEpoch);
  });
}
