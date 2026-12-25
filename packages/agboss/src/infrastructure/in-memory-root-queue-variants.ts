import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { notedInMemoryOver } from "./in-memory-root-over.js";
import { isUnstartablePin, type RootClaimEligibility } from "./root-claim.js";
import type { QueuedRootExecution } from "./root-execution-queue.repository.js";
import {
  ENDED_HOUR_MS,
  NOT_ENDED,
  isUnclaimedRoot,
  variantRankOf,
  type EndedOfVariant,
  type QueuedOfVariant,
} from "./root-queue-results.js";

/** The queued roots of experiments in memory (#1665): their release to control and their count, each one synchronous step. */

/** Releases the rows `isStatus` and `isChosen` pick: a shadow is dropped, its id told that it is over (#1689), any other is a plain root of control again; how many. */
function releasedIn(
  database: InMemoryDatabase,
  now: Date,
  isStatus: (root: QueuedRootExecution) => boolean,
  isChosen: (root: QueuedRootExecution) => boolean,
): number {
  let count = 0;
  for (const [key, root] of [...database.rootQueue]) {
    if (!isStatus(root) || !isChosen(root)) continue;
    count += 1;
    if (root.isShadowDryRun === true) {
      notedInMemoryOver(database, root, now.getTime());
      database.rootQueue.delete(key);
    } else
      database.rootQueue.set(key, {
        ...root,
        targetBuildId: undefined,
        targetProfile: undefined,
        experimentId: undefined,
        variantId: undefined,
      });
  }
  if (count > 0) for (const wake of database.rootQueueWatchers) wake();
  return count;
}

/** `RootExecutionQueueRepository.releasePinnedBuildForExperiment` (queued and parked rows, #1890). */
export const releasedOfExperimentIn = (
  database: InMemoryDatabase,
  now: Date,
  experimentId: string,
  variantId: string | undefined,
): number =>
  releasedIn(
    database,
    now,
    isUnclaimedRoot,
    (root) =>
      root.experimentId === experimentId &&
      (variantId === undefined || root.variantId === variantId),
  );

/** `RootExecutionQueueRepository.releaseUnstartablePins` (queued rows only). */
export const releasedUnstartableIn = (
  database: InMemoryDatabase,
  now: Date,
  eligibility: RootClaimEligibility,
  queuedBefore: Date,
): number =>
  releasedIn(
    database,
    now,
    (root) => root.status === ExecutionRecordStatus.Queued,
    (root) => isUnstartablePin(root, eligibility, queuedBefore),
  );

/** `RootExecutionQueueRepository.queuedOfVariants`. */
export function queuedOfVariantsIn(database: InMemoryDatabase): readonly QueuedOfVariant[] {
  const groups = new Map<string, QueuedOfVariant>();
  for (const root of database.rootQueue.values()) {
    const { experimentId, variantId, targetBuildId, targetProfile, queuedAt } = root;
    if (root.status !== ExecutionRecordStatus.Queued || root.erased === true) continue;
    if (experimentId === undefined || variantId === undefined) continue;
    const isShadowDryRun = root.isShadowDryRun === true;
    const of = { experimentId, variantId, targetBuildId, targetProfile, isShadowDryRun };
    const key = variantRankOf(of);
    const known = groups.get(key);
    const oldest = known === undefined ? queuedAt : known.oldestQueuedAt;
    groups.set(key, {
      ...of,
      queued: (known?.queued ?? 0) + 1,
      oldestQueuedAt: queuedAt < oldest ? queuedAt : oldest,
    });
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, group]) => group);
}

/** Whether the root is a live one that a worker claimed and that ended, its row still its own. */
const hasRun = (root: QueuedRootExecution): boolean =>
  root.claimedAt !== undefined &&
  root.isShadowDryRun !== true &&
  root.erased !== true &&
  !NOT_ENDED.includes(root.status);

/** `RootExecutionQueueRepository.endedOfExperiment`. */
export function endedOfExperimentIn(
  database: InMemoryDatabase,
  experimentId: string,
): readonly EndedOfVariant[] {
  const byHour = new Map<string, EndedOfVariant>();
  for (const root of database.rootQueue.values()) {
    const { variantId, endedAt } = root;
    if (root.experimentId !== experimentId || variantId === undefined) continue;
    if (endedAt === undefined || !hasRun(root)) continue;
    const hourStartMs = Math.floor(endedAt.getTime() / ENDED_HOUR_MS) * ENDED_HOUR_MS;
    const key = JSON.stringify([variantId, hourStartMs]);
    byHour.set(key, { variantId, hourStartMs, ended: (byHour.get(key)?.ended ?? 0) + 1 });
  }
  return [...byHour.values()].sort((left, right) =>
    left.variantId === right.variantId
      ? left.hourStartMs - right.hourStartMs
      : left.variantId < right.variantId
        ? -1
        : 1,
  );
}
