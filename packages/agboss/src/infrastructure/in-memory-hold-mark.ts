import { memoryStatusLog, type NewStatusTransition } from "../turns/index.js";
import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import { erasedWriteOf } from "./erasure-write.js";
import {
  heldCursorOf,
  heldCursorParsed,
  holdReasonOfWord,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HoldActionPlan,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
} from "./execution-hold.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";

/**
 * The framework's hold on a tree in memory (#1458, ADR-0040): `hold` and `holdEpoch` on the tree's fence
 * row (`database.treeFences`), beside the operator's pause. Every operation is one synchronous step, so
 * it is atomic: the hold, its epoch, the raised fence and the history row land together.
 */

/** A hold as its row keeps it, with its epoch. */
const shownOf = (row: TreeFenceRow, hold: NonNullable<TreeFenceRow["hold"]>): FrameworkHold => ({
  ...hold,
  holdEpoch: row.holdEpoch ?? 1,
});

/** The hold a request makes at `now`: its reason and build, not lifting yet. */
const newHoldOf = (
  request: FrameworkHoldRequest,
  now: number,
): NonNullable<TreeFenceRow["hold"]> => ({
  ...holdReasonOfWord(request.reason),
  ...(request.heldByBuildId === undefined ? {} : { heldByBuildId: request.heldByBuildId }),
  heldAt: now,
  liftAt: null,
});

/**
 * An erased tree takes no hold and no history row (#1604); nor does a collected one (#1689 re-review): no hold writes its
 * fence row again, at epoch 1, its fence lost.
 */
function refusedIfOver(database: InMemoryDatabase, tree: ExecutionTree): void {
  refusedIfErasedInMemory(database, tree, "raiseFrameworkHold");
  if (isInMemoryFenceCollected(database, tree)) throw erasedWriteOf(tree, "raiseFrameworkHold");
}

/**
 * Raises the hold: only when the tree has none — the epoch rises by one, `heldAt` is `now` and
 * `fencedThroughToken` becomes `GREATEST(itself, the root lease's token)`. A repeat on a held tree
 * changes nothing and returns the hold as it stands (the first reason stays), the fence refreshed.
 */
export function raisedInMemoryHold(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  raise: {
    readonly request: FrameworkHoldRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition;
  },
): FrameworkHold {
  refusedIfOver(database, tree);
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  const rootToken = database.executionLeases.get(key)?.lease.token ?? 0;
  const fencedThroughToken = Math.max(stored?.fencedThroughToken ?? 0, rootToken);
  if (stored?.hold !== undefined) {
    database.treeFences.set(key, { ...stored, fencedThroughToken });
    return shownOf(stored, stored.hold);
  }
  const holdEpoch = (stored?.holdEpoch ?? 0) + 1;
  const hold = newHoldOf(raise.request, raise.now);
  database.treeFences.set(key, {
    ...stored,
    hold,
    holdEpoch,
    fencedThroughToken,
    holdActionAt: raise.now,
  });
  if (raise.transition !== undefined)
    memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
      raise.transition,
      new Date(raise.now),
    );
  return { ...hold, holdEpoch };
}

/** Whether the row's hold is the one of `holdEpoch`; any hold when none is named. */
const isEpochOf = (
  { holdEpoch: current = 1 }: { readonly holdEpoch?: number | undefined },
  holdEpoch: number | undefined,
): boolean => holdEpoch === undefined || current === holdEpoch;

/** Latches the lift's start once: the first instant stays; `undefined` for a tree not held. */
export function latchedInMemoryHoldLift(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  now: number,
  holdEpoch?: number,
): FrameworkHold | undefined {
  refusedIfErasedInMemory(database, tree, "latchHoldLift");
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  if (stored?.hold === undefined || !isEpochOf(stored, holdEpoch)) return undefined;
  const hold = { ...stored.hold, liftAt: stored.hold.liftAt ?? now };
  database.treeFences.set(key, { ...stored, hold });
  return { ...hold, holdEpoch: stored.holdEpoch ?? 1 };
}

/** Clears the hold; the epoch and the fence stay. A tree not held is a no-op. */
export function clearedInMemoryHold(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  clear: {
    readonly now: number;
    readonly transition?: NewStatusTransition;
    readonly holdEpoch?: number | undefined;
  },
): void {
  refusedIfErasedInMemory(database, tree, "clearFrameworkHold");
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  if (stored?.hold === undefined || !isEpochOf(stored, clear.holdEpoch)) return;
  const cleared = { ...stored };
  Reflect.deleteProperty(cleared, "hold");
  Reflect.deleteProperty(cleared, "holdActionAt");
  database.treeFences.set(key, cleared);
  if (clear.transition !== undefined)
    memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
      clear.transition,
      new Date(clear.now),
    );
}

/** Keeps when the hold's policy acts next, for the hold of that epoch while no lift of it began; else nothing. */
export function plannedInMemoryHoldAction(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  plan: HoldActionPlan,
): void {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  if (stored?.hold?.liftAt !== null || stored.holdEpoch !== plan.holdEpoch) return;
  database.treeFences.set(key, { ...stored, holdActionAt: plan.at });
}

/** Binary order, as a SQL `ORDER BY` of a text column in SQLite: the same on every store. */
const compared = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Whether a held tree is past the cursor in the `(tenantId, rootExecutionId)` order. */
const isAfter = (tree: HeldTree, after: ReturnType<typeof heldCursorParsed>): boolean =>
  after === undefined ||
  compared(tree.tenantId, after.tenantId) > 0 ||
  (tree.tenantId === after.tenantId && compared(tree.rootExecutionId, after.rootExecutionId) > 0);

/** Whether a held tree matches the query's filters. */
const matches = (tree: HeldTree, query: HeldTreeQuery): boolean =>
  (query.tenantId === undefined || tree.tenantId === query.tenantId) &&
  (query.reason === undefined || tree.hold.reason === query.reason) &&
  (query.heldByBuildId === undefined || tree.hold.heldByBuildId === query.heldByBuildId);

/** Every held tree of the database as a `HeldTree`. */
function heldTreesIn(database: InMemoryDatabase): HeldTree[] {
  const found: HeldTree[] = [];
  for (const [key, row] of database.treeFences) {
    if (row.hold === undefined) continue;
    const parts = key.split("\u0000");
    // Stryker disable next-line StringLiteral: the key is `treeKeyOf`'s, always two parts, so the default of the first is never read
    const tenantId = parts[0] ?? "";
    // Stryker disable next-line StringLiteral: the key is `treeKeyOf`'s, always two parts, so the default of the second is never read
    const rootExecutionId = parts[1] ?? "";
    found.push({
      tenantId,
      rootExecutionId,
      hold: shownOf(row, row.hold),
      nextActionAt: row.holdActionAt ?? null,
    });
  }
  return found;
}

/** One page of the held trees, ordered by `(tenantId, rootExecutionId)`, after the cursor. */
export function heldInMemory(database: InMemoryDatabase, query: HeldTreeQuery): HeldTreePage {
  const after = heldCursorParsed(query.after);
  const rest = heldTreesIn(database)
    .filter((tree) => matches(tree, query))
    .sort(
      (a, b) => compared(a.tenantId, b.tenantId) || compared(a.rootExecutionId, b.rootExecutionId),
    )
    .filter((tree) => isAfter(tree, after));
  const items = rest.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    ...(rest.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
  };
}
