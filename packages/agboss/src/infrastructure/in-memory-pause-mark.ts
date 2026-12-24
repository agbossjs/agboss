import { InterruptMode as Mode } from "../app/interrupt-types.js";
import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import { memoryStatusLog, type NewStatusTransition } from "../turns/index.js";
import type { PauseMarks, PauseRequest } from "./execution-lease-contract.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";

/**
 * A tree's external pause on its in-memory fence row (#1341c, #1336): `externalPause` while an
 * operator's `app.pause` holds it, and `fencedThroughToken`, which only ever rises (`GREATEST`) and
 * which `unpause` never lowers. A tree with no lease yet is fenced at token 0.
 */

/** Marks the tree paused from outside; an `Immediate` pause fences the row's current token and below. */
export function pausedInMemory(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  pause: {
    readonly request: PauseRequest;
    readonly now: number;
    readonly transition?: NewStatusTransition;
  },
): Promise<void> {
  // an erased tree never takes an operator's reason back, nor a history row (#1604)
  refusedIfErasedInMemory(database, tree, "requestPause");
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isInMemoryFenceCollected(database, tree)) return Promise.resolve();
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  const { request } = pause;
  const wasPaused = stored?.externalPause !== undefined;
  // an `Immediate` pause fences the root lease's token and below; any other leaves the fence the row has
  const rootToken = database.executionLeases.get(key)?.lease.token ?? 0;
  database.treeFences.set(key, {
    ...stored,
    externalPause: pausedAs(stored, request),
    ...fenceOf(stored, request.mode, rootToken),
  });
  // the mark and its history row land in one synchronous step; a repeat writes none
  if (!wasPaused && pause.transition !== undefined)
    memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
      pause.transition,
      new Date(pause.now),
    );
  return Promise.resolve();
}

/** The pause as set: the mode only escalates — a repeat that asks `AfterStep` of an `Immediate` pause changes nothing. */
function pausedAs(stored: TreeFenceRow | undefined, request: PauseRequest) {
  return {
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    mode: stored?.externalPause?.mode === Mode.Immediate ? Mode.Immediate : request.mode,
  };
}

/** An `Immediate` pause fences the root lease's token; any other leaves the fence the row has. */
const fenceOf = (stored: TreeFenceRow | undefined, mode: Mode, rootToken: number) =>
  mode === Mode.Immediate
    ? { fencedThroughToken: Math.max(stored?.fencedThroughToken ?? 0, rootToken) }
    : {};

/** Lifts the pause; the fence stays. */
export function unpausedInMemory(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  lift: { readonly now: number; readonly transition?: NewStatusTransition },
): Promise<void> {
  refusedIfErasedInMemory(database, tree, "unpause");
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  if (stored?.externalPause === undefined) return Promise.resolve();
  const lifted = { ...stored };
  Reflect.deleteProperty(lifted, "externalPause");
  database.treeFences.set(key, lifted);
  if (lift.transition !== undefined)
    memoryStatusLog(database.statusTransitions, database.actors.guard).appended(
      lift.transition,
      new Date(lift.now),
    );
  return Promise.resolve();
}

/** The tree's external pause and its fence. */
export function inMemoryPauseOf(database: InMemoryDatabase, tree: ExecutionTree): PauseMarks {
  const row = database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  return {
    ...(row?.hold === undefined ? {} : { hold: { ...row.hold, holdEpoch: row.holdEpoch ?? 1 } }),
    ...(row?.externalPause === undefined ? {} : { pause: row.externalPause }),
    ...(row?.fencedThroughToken === undefined
      ? {}
      : { fencedThroughToken: row.fencedThroughToken }),
  };
}
