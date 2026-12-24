import type { DatabaseSync } from "node:sqlite";
import { isFenceCollected } from "./sqlite-erasure-trees.js";
import { z } from "zod";
import { checkedInterruptMode } from "../../app/interrupt-mode.js";
import { InterruptMode } from "../../app/interrupt-types.js";
import { sqliteStatusLog, type NewStatusTransition } from "../../turns/index.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { refusedIfErased } from "./sqlite-erasure-late.js";
import type { PauseMarks, PauseRequest } from "../execution-lease-contract.js";
import { HoldReason, type FrameworkHold } from "../execution-hold.js";

/**
 * The external pause on a SQLite file (#1341c): the columns `is_externally_paused`,
 * `external_pause_reason` and `fenced_through_token` of the tree's row of `agboss_tree_fences`, written
 * by the lease store's `requestPause` / `unpause` inside its `BEGIN IMMEDIATE` transaction, with the
 * thread's history row. `fenced_through_token` only ever rises (`MAX`) and `unpause` never lowers it.
 */

interface Tree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

const PauseRow = z.object({
  is_externally_paused: z.number(),
  external_pause_reason: z.string().nullable(),
  external_pause_mode: z.string().nullable(),
  fenced_through_token: z.number().nullable(),
  hold_reason: z.string().nullable(),
  hold_build: z.string().nullable(),
  held_at: z.number().nullable(),
  lift_at: z.number().nullable(),
  hold_epoch: z.number(),
});

const rowOf = (database: DatabaseSync, tree: Tree) => {
  const row = database
    .prepare(
      `SELECT is_externally_paused, external_pause_reason, external_pause_mode, fenced_through_token,
         hold_reason, hold_build, held_at, lift_at, hold_epoch
       FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .get(tree.tenantId, tree.rootExecutionId);
  return row === undefined ? undefined : PauseRow.parse(row);
};

/** The tree's external pause and its fence. */
export function pauseMarksOf(database: DatabaseSync, tree: Tree): PauseMarks {
  const row = rowOf(database, tree);
  if (row === undefined) return {};
  const reason =
    row.external_pause_reason === null
      ? undefined
      : z.string().parse(JSON.parse(row.external_pause_reason));
  const hold = holdOf(row);
  return {
    ...(hold === undefined ? {} : { hold }),
    ...(row.is_externally_paused === 0
      ? {}
      : {
          pause: {
            ...(reason === undefined ? {} : { reason }),
            mode:
              row.external_pause_mode === InterruptMode.Immediate
                ? InterruptMode.Immediate
                : InterruptMode.AfterStep,
          },
        }),
    ...(row.fenced_through_token === null ? {} : { fencedThroughToken: row.fenced_through_token }),
  };
}

/** The framework's hold the row carries (#1458); `undefined` when none is raised. */
const holdOf = (row: z.infer<typeof PauseRow>): FrameworkHold | undefined => {
  const reason = Object.values(HoldReason).find((one) => one === row.hold_reason);
  if (reason === undefined || row.held_at === null) return undefined;
  return {
    reason,
    ...(row.hold_build === null ? {} : { heldByBuildId: row.hold_build }),
    heldAt: row.held_at,
    liftAt: row.lift_at,
    holdEpoch: row.hold_epoch,
  };
};

/**
 * A reclaim of the root lease at the token `next` (#1341c), in the reclaim's own transaction: while an
 * `Immediate` pause is set, `fenced_through_token` rises to the reclaimed token — a holder that
 * yielded under the pause gets no token above the fence. The fence row is written by this and the
 * marks' own operations only; the lease's write is a statement of its own on its own table.
 */
export function raisedFenceOnReclaim(database: DatabaseSync, tree: Tree, next: number): void {
  database
    .prepare(
      `UPDATE agboss_tree_fences SET fenced_through_token = MAX(COALESCE(fenced_through_token, 0), ?)
       WHERE tenant_id = ? AND root_execution_id = ?
         AND ((is_externally_paused = 1 AND external_pause_mode = '${InterruptMode.Immediate}')
           OR hold_reason IS NOT NULL)`,
    )
    .run(next, tree.tenantId, tree.rootExecutionId);
}

/**
 * A reclaim of the root lease in one transaction (#1341c): `reclaim` is the lease's own statement, its
 * result is the reclaimed row count; when it changed the row, the fence follows it at the next token.
 */
export function reclaimedUnderFence(
  connection: SqliteConnection,
  lease: Tree & { readonly token: number },
  reclaim: () => { readonly changes: number | bigint },
): boolean {
  return connection.transaction(() => {
    const isReclaimed = Number(reclaim().changes) === 1;
    if (isReclaimed) raisedFenceOnReclaim(connection.database, lease, lease.token + 1);
    return isReclaimed;
  });
}

/** Marks the tree paused from outside, in the caller's transaction (see `ExecutionLeaseRepository.requestPause`). */
export function markedPaused(
  database: DatabaseSync,
  tree: Tree,
  pause: {
    readonly request: PauseRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition;
  },
): void {
  // an erased tree never takes an operator's reason back, nor a history row (#1604)
  refusedIfErased(database, tree, "requestPause");
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isFenceCollected(database, tree)) return;
  const wasPaused = rowOf(database, tree)?.is_externally_paused === 1;
  const reason = pause.request.reason === undefined ? null : JSON.stringify(pause.request.reason);
  const isImmediate = pause.request.mode === InterruptMode.Immediate;
  // an `Immediate` pause fences the root lease's token and below (0 for a tree with no lease yet)
  const leaseEpoch = database
    .prepare(
      "SELECT lease_epoch FROM execution_leases WHERE tenant_id = ? AND root_execution_id = ?",
    )
    .get(tree.tenantId, tree.rootExecutionId);
  const rootToken =
    leaseEpoch === undefined
      ? 0
      : z.object({ lease_epoch: z.number() }).parse(leaseEpoch).lease_epoch;
  database
    .prepare(
      `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, is_externally_paused,
         external_pause_reason, fenced_through_token, external_pause_mode)
       VALUES (?, ?, 1, ?, ?, ?)
       ON CONFLICT (tenant_id, root_execution_id) DO UPDATE SET
         is_externally_paused = 1, external_pause_reason = excluded.external_pause_reason,
         external_pause_mode = CASE WHEN agboss_tree_fences.is_externally_paused = 1
           AND agboss_tree_fences.external_pause_mode = 'immediate' THEN 'immediate'
           ELSE excluded.external_pause_mode END,
         fenced_through_token = CASE WHEN ? THEN MAX(COALESCE(agboss_tree_fences.fenced_through_token, 0),
           ?) ELSE agboss_tree_fences.fenced_through_token END`,
    )
    .run(
      ...[tree.tenantId, tree.rootExecutionId, reason, isImmediate ? rootToken : null],
      ...[pause.request.mode, isImmediate ? 1 : 0, rootToken],
    );
  if (!wasPaused && pause.transition !== undefined)
    sqliteStatusLog(database).appended(pause.transition, new Date(pause.now));
}

/** Lifts the pause in the caller's transaction; the fence stays. */
export function liftedPause(
  database: DatabaseSync,
  tree: Tree,
  lift: { readonly now: number; readonly transition?: NewStatusTransition },
): void {
  refusedIfErased(database, tree, "unpause");
  if (rowOf(database, tree)?.is_externally_paused !== 1) return;
  database
    .prepare(
      `UPDATE agboss_tree_fences SET is_externally_paused = 0, external_pause_reason = NULL,
         external_pause_mode = NULL
       WHERE tenant_id = ? AND root_execution_id = ?`,
    )
    .run(tree.tenantId, tree.rootExecutionId);
  if (lift.transition !== undefined)
    sqliteStatusLog(database).appended(lift.transition, new Date(lift.now));
}

/** `markedPaused` in a `BEGIN IMMEDIATE` of its own (see `stopRequestedOn`). */
export function pausedOn(
  connection: SqliteConnection,
  tree: Tree,
  pause: {
    readonly request: PauseRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition | undefined;
  },
): void {
  checkedInterruptMode("requestPause", pause.request.mode);
  connection.transaction(() => {
    markedPaused(connection.database, tree, {
      request: pause.request,
      now: pause.now,
      ...(pause.transition ? { transition: pause.transition } : {}),
    });
  });
}

/** `liftedPause` in a `BEGIN IMMEDIATE` of its own. */
export function unpausedOn(
  connection: SqliteConnection,
  tree: Tree,
  lift: { readonly now: number; readonly transition?: NewStatusTransition | undefined },
): void {
  connection.transaction(() => {
    liftedPause(connection.database, tree, {
      now: lift.now,
      ...(lift.transition ? { transition: lift.transition } : {}),
    });
  });
}
