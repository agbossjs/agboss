import { InterruptMode } from "../app/interrupt-types.js";
import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { memoryStatusLog, type NewStatusTransition } from "../turns/index.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import { isLeaseOfAnother, type TreeEndGuard } from "./finishing-lease.js";
import type { CancelRequestOptions } from "./execution-lease-contract.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import { refusesStop } from "./execution-undo.js";
import { undoFenceOf } from "./in-memory-undo.js";

/**
 * A tree's marks in memory (#909, #1117, #1336): the cancel mark, the stop and the pause on the
 * tree's own fence row (`database.treeFences`, the in-memory `agboss_tree_fences`, ADR-0037) — set
 * once and kept for good, written by no lease operation. A tree marked before its first acquire has
 * this row and no lease row: its first acquire is token 1 and no takeover, as of a key with no row.
 */

/**
 * A reclaim of the root lease at `token` (#1341c): while an `Immediate` pause is set the fence rises
 * to it (`GREATEST`) in the same synchronous step as the lease's write, so the holder gets no token
 * above the fence.
 */
export function raisedFenceOnReclaim(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  token: number,
): void {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  // an `Immediate` pause or the framework's hold (#1458): the reclaimed token is fenced in the same step
  if (stored?.externalPause?.mode !== InterruptMode.Immediate && stored?.hold === undefined) return;
  database.treeFences.set(key, {
    ...stored,
    fencedThroughToken: Math.max(stored.fencedThroughToken ?? 0, token),
  });
}

/**
 * Marks the tree's cancel at `now` (ms) on its fence row: once. With `expectedHoldEpoch` (#1552) only while the tree
 * is held at that epoch with no lift latched — else `false`, nothing written.
 */
export function markedInMemoryCancel(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  now: number,
  transition?: NewStatusTransition,
  options?: CancelRequestOptions,
): Promise<boolean> {
  // an erased tree takes no mark and no history row (#1604): before every other check
  refusedIfErasedInMemory(database, tree, "requestCancel");
  const expected = options?.expectedHoldEpoch;
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again (and nobody holds it, so
  // a cancel bound to a hold is refused)
  if (isInMemoryFenceCollected(database, tree)) return Promise.resolve(expected === undefined);
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  if (expected !== undefined && !isHeldAt(stored, expected)) return Promise.resolve(false);
  if (stored?.cancelRequestedAt === undefined) {
    database.treeFences.set(key, { ...stored, cancelRequestedAt: now });
    // the mark and its history row land in one synchronous step (#1341d)
    if (transition !== undefined)
      memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
        transition,
        new Date(now),
      );
  }
  return Promise.resolve(true);
}

/** Whether the fence row holds the tree at `epoch` with no lift latched (#1552). */
const isHeldAt = (row: TreeFenceRow | undefined, epoch: number): boolean =>
  row?.hold?.liftAt === null && row.holdEpoch === epoch;

/** Whether the tree's fence row carries its cancel mark (#1152). */
export const isInMemoryCancelMarked = (database: InMemoryDatabase, tree: ExecutionTree): boolean =>
  database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.cancelRequestedAt !==
  undefined;

/**
 * Marks the tree's stop on its fence row (#1341b): the mode only
 * escalates (`AfterStep` to `Immediate`), a repeat changes nothing. The history row, when given, is
 * written in the same synchronous step, and only when this call set or escalated the mark. `false`: the undo of the whole
 * tree has begun, nothing written; a held tree's stop is marked as such, for good.
 */
export function markedInMemoryStop(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  stop: {
    readonly mode: InterruptMode;
    readonly now: number;
    readonly transition?: NewStatusTransition;
  },
): Promise<boolean> {
  refusedIfErasedInMemory(database, tree, "requestStop");
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isInMemoryFenceCollected(database, tree)) return Promise.resolve(true);
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const fence = undoFenceOf(database.treeFences.get(key));
  if (refusesStop(fence)) return Promise.resolve(false);
  if (fence.isHeld)
    database.treeFences.set(key, { ...database.treeFences.get(key), isHeldStop: true });
  const stored = database.treeFences.get(key);
  const isNew = stored?.stopMode === undefined;
  const isEscalated =
    stored?.stopMode === InterruptMode.AfterStep && stop.mode === InterruptMode.Immediate;
  if (!isNew && !isEscalated) return Promise.resolve(true);
  database.treeFences.set(key, { ...stored, stopMode: stop.mode });
  if (stop.transition !== undefined)
    memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
      stop.transition,
      new Date(stop.now),
    );
  return Promise.resolve(true);
}

/** The mode of the tree's stop mark, `undefined` for a tree never stopped. */
export const inMemoryStopOf = (
  database: InMemoryDatabase,
  tree: ExecutionTree,
): { readonly mode: InterruptMode } | undefined => {
  const mode = database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.stopMode;
  return mode === undefined ? undefined : { mode };
};

/**
 * What a tree's in-memory rows say to a write that ends it (#1341b, #1850), read in that write's own synchronous step, so that
 * neither a mark nor a take of the lease lands in between.
 */
export function inMemoryEndGuardOf(database: InMemoryDatabase): TreeEndGuard {
  const isLeaseLost: TreeEndGuard["isLeaseLost"] = (tree, lease) =>
    isLeaseOfAnother(
      database.executionLeases.get(treeKeyOf(tree.tenantId, tree.rootExecutionId))?.lease,
      lease,
    );
  return {
    isLeaseLost,
    isInterrupted: (tree, lease) =>
      isInMemoryCancelMarked(database, tree) ||
      inMemoryStopOf(database, tree) !== undefined ||
      isLeaseLost(tree, lease),
  };
}
