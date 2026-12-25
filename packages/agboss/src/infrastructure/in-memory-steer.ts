import { memoryStatusLog } from "../turns/index.js";
import { isInMemoryFenceCollected } from "./in-memory-erasure-reach.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { PendingSteer, SteerClaim, SteerRecorded, SteerRecording } from "./execution-steer.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import { isStartBlockedInMemory } from "./in-memory-start-blocks.js";
import { refusedIfErasedInMemory } from "./in-memory-erasure-late.js";
import {
  assertSteerable,
  claimedSteerOf,
  steerStatusRowOf,
  supersededOf,
  type SteerFenceFacts,
} from "./steer-rows.js";

/**
 * A tree's pending directive on its in-memory fence row (#1529, `pendingSteer`): each operation one
 * synchronous step — its checks, its write and its status-history row — so no other operation of the
 * instance lands in between. Loaded with the first steer.
 */

/** The fence row's facts a steer's checks read. */
function factsOf(row: TreeFenceRow | undefined): SteerFenceFacts | undefined {
  if (row === undefined) return undefined;
  return {
    isErased: row.erasedAt !== undefined,
    isCancelRequested: row.cancelRequestedAt !== undefined,
    isStopRequested: row.stopMode !== undefined,
    isHeld: row.hold !== undefined,
    ownerId: row.ownerId,
    threadId: row.threadId,
  };
}

/** `recordSteer`: checked, written and its history row appended in one step, at `now` (ms). */
export function recordedInMemorySteer(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  recording: SteerRecording,
  now: number,
): SteerRecorded {
  // #1689 review: a collected tree is over and holds nothing: no fence row is written for it again
  if (isInMemoryFenceCollected(database, tree)) return { superseded: undefined };
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  assertSteerable(tree, recording, factsOf(stored), (keys) =>
    isStartBlockedInMemory(database, keys),
  );
  // the owner and thread the steer names, kept where the row has none: an erasure by either finds the tree
  database.treeFences.set(key, {
    ...stored,
    ownerId: stored?.ownerId ?? recording.ownerId,
    threadId: stored?.threadId ?? recording.transition.threadId,
    pendingSteer: { ...recording.steer },
  });
  const log = memoryStatusLog(database.statusTransitions, database.actors.guard);
  log.appended(steerStatusRowOf(log, recording.transition), new Date(now));
  return { superseded: supersededOf(stored?.pendingSteer) };
}

/** `pendingSteerOf`: a copy of the row's directive. */
export const inMemorySteerOf = (
  database: InMemoryDatabase,
  tree: ExecutionTree,
): PendingSteer | undefined => {
  const steer = database.treeFences.get(
    treeKeyOf(tree.tenantId, tree.rootExecutionId),
  )?.pendingSteer;
  return steer === undefined ? undefined : { ...steer };
};

/** `claimSteer`: the claim decided and written in one step. */
export function claimedInMemorySteer(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  steerId: string,
  claimKey: string,
): SteerClaim | undefined {
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  const claim = claimedSteerOf(stored?.pendingSteer, steerId, claimKey);
  if (claim?.isFirst === true)
    database.treeFences.set(key, { ...stored, pendingSteer: claim.steer });
  return claim === undefined ? undefined : { ...claim, steer: { ...claim.steer } };
}

/** `clearSteer`: the directive removed when it is still `steerId`. */
export function clearedInMemorySteer(
  database: InMemoryDatabase,
  tree: ExecutionTree,
  steerId: string,
): PendingSteer | undefined {
  // an erased tree's row takes no write but markErased's (#1604)
  refusedIfErasedInMemory(database, tree, "clearSteer");
  const key = treeKeyOf(tree.tenantId, tree.rootExecutionId);
  const stored = database.treeFences.get(key);
  const steer = stored?.pendingSteer;
  if (steer?.steerId !== steerId) return undefined;
  const cleared: TreeFenceRow = { ...stored };
  Reflect.deleteProperty(cleared, "pendingSteer");
  database.treeFences.set(key, cleared);
  return { ...steer };
}
