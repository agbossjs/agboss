import type { ChildExecutionQueueWatch } from "./child-queue-results.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import { givenBackIn } from "./in-memory-queue-levels.js";
import { byBytes } from "./in-memory-root-queue-ops.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import { isParkedRoot, type RunningRootPage } from "./root-queue-results.js";

/** Parking a root that never began, and queueing it again (#1890), in memory: each a synchronous step, so each is atomic. */

export const isRunningRoot = ({ status }: QueuedRootExecution): boolean =>
  status === ExecutionRecordStatus.Running;

/** Whether the row is the one a park names: a `Queued` one, or with `claimedAt` the claim made then. */
const isParkable = (row: QueuedRootExecution, claimedAt: Date | undefined): boolean =>
  claimedAt === undefined
    ? row.status === ExecutionRecordStatus.Queued
    : row.status === ExecutionRecordStatus.Running &&
      row.claimedAt?.getTime() === claimedAt.getTime();

/** The root parked, and a claim's charge given back to its tenant with it (#1616); `true` when this call did it. */
export function parkedIn(
  database: InMemoryDatabase,
  root: { readonly tenantId: string; readonly executionId: string },
  claimedAt: Date | undefined,
): boolean {
  const { rootQueue } = database;
  const key = treeKeyOf(root.tenantId, root.executionId);
  const stored = rootQueue.get(key);
  if (stored === undefined || !isParkable(stored, claimedAt)) return false;
  givenBackIn(database, "root", stored);
  rootQueue.set(key, {
    ...stored,
    status: ExecutionRecordStatus.Paused,
    instanceId: undefined,
    claimedAt: undefined,
    isWaiting: undefined,
    fairCharge: undefined,
  });
  return true;
}

/** The parked root queued again, the claimers woken; `true` when this call did it. */
export function unparkedIn(
  { rootQueue, rootQueueWatchers }: InMemoryDatabase,
  root: { readonly tenantId: string; readonly executionId: string },
): boolean {
  const key = treeKeyOf(root.tenantId, root.executionId);
  const stored = rootQueue.get(key);
  if (stored === undefined || !isParkedRoot(stored)) return false;
  rootQueue.set(key, { ...stored, status: ExecutionRecordStatus.Queued });
  for (const wake of rootQueueWatchers) wake();
  return true;
}

/** Calls `onQueued` for every root queued from now on, until it is closed: `RootExecutionQueueRepository.watchQueued`. */
export function watchedIn(
  { rootQueueWatchers }: InMemoryDatabase,
  onQueued: () => void,
): ChildExecutionQueueWatch {
  rootQueueWatchers.add(onQueued);
  return {
    close: () => {
      rootQueueWatchers.delete(onQueued);
      return Promise.resolve();
    },
  };
}

/** A page of the rows `isIn` picks, by key: as a store compares its text bytes, whatever order they were saved in. */
export function rootPageIn(
  { rootQueue }: InMemoryDatabase,
  isIn: (root: QueuedRootExecution) => boolean,
  limit: number,
  after = "",
): RunningRootPage {
  const found = [...rootQueue]
    .filter(([key, root]) => isIn(root) && byBytes(key, after) > 0)
    .sort(([first], [second]) => byBytes(first, second));
  const page = found.slice(0, limit);
  const last = page.at(-1)?.[0];
  return {
    items: page.map(([, root]) => root),
    ...(found.length > limit && last !== undefined ? { nextCursor: last } : {}),
  };
}
