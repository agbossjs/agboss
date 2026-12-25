import { ExecutionRecordStatus } from "./execution-record-status.js";
import { treeKeyOf, type InMemoryDatabase, type TreeFenceRow } from "./in-memory-database.js";
import type { Clock } from "./clock.js";
import { demandRecordsOn, type DemandRecord } from "./in-memory-demand-records.js";
import { stepOf } from "./in-memory-step.js";
import {
  demandRecordsOf,
  fenceOf,
  isAsked,
  isEnding,
  isErased,
  isFree,
  isFrozen,
  isIn,
  isMirrored,
  isMovable,
  isRetired,
  isRootMovable,
  isRootRefused,
  leaseOf,
} from "./in-memory-wake-clauses.js";
import { waitingIn } from "./in-memory-wake-queues.js";
import { isPollDueAt } from "./pause-poll-transitions.js";
import { PauseStatus, type PauseRecord } from "./pause-record.js";
import { isAtOrBefore, isBefore } from "./instants.js";
export { childDemandByRootIn, childDemandRootsIn } from "./in-memory-split-demand.js";
import type { ChildDemandCounts, DemandQuery, UnleasedRootCounts } from "./wake-demand.js";
import { RESEND_WAIT } from "./wake-demand-waits.js";
import { isUnfinishedErasure } from "./execution-erasure.js";
import { isRefused } from "./in-memory-wake-refusals.js";
import { WakeRefusalKind } from "./wake-refusals.js";
import { StatusTrigger, ThreadStatus, type TurnStore } from "../turns/index.js";

/**
 * The wake demand (#786) of the in-memory defaults: the same rules as `sqlite/sqlite-wake-demand.ts`, over the maps of
 * `InMemoryDatabase` and the records its record store shows (`demandRecords`).
 */

/** `ExecutionRecordRepository.countUnleasedRunningRoots`; `open`: the trees an open pause rests, by their key. */
export function unleasedRootsIn(
  database: InMemoryDatabase,
  now: Date,
  query: DemandQuery,
): UnleasedRootCounts {
  const records = demandRecordsOf(database);
  const asked = (status: ExecutionRecordStatus): readonly DemandRecord[] =>
    records
      .withStatus(status)
      .filter(
        (record) =>
          isAsked(records, record, record, query) && !isRootRefused(database, record, query, now),
      );
  const running = asked(ExecutionRecordStatus.Running).filter((record) =>
    isRootMovable(fenceOf(database, record)),
  );
  const leaseRow = (record: DemandRecord) =>
    leaseOf(database, record.tenantId, record.rootExecutionId);
  return {
    unleasedRunningRoots: running.filter((record) => isFree(leaseRow(record), now)).length,
    unfinishedMoves: asked(ExecutionRecordStatus.Paused).filter(
      (record) => !isRetired(leaseRow(record)) && hasUnfinishedMove(database, record),
    ).length,
    clusterLeased: running
      .filter((record) => isMirrored(leaseRow(record)))
      .map(({ tenantId, rootExecutionId }) => ({ tenantId, rootExecutionId })),
  };
}

/** The last status change of a thread an operator parked, and of one whose lift was marked. */
const PARKED: readonly string[] = [ThreadStatus.ExternallyPaused, ThreadStatus.Held];
const UNPARKING: readonly string[] = [StatusTrigger.Unpause, StatusTrigger.LiftHold];

function hasUnfinishedMove(database: InMemoryDatabase, record: DemandRecord): boolean {
  const fence = fenceOf(database, record);
  if (isErased(fence)) return false;
  if (isEnding(fence)) return true;
  if (database.pauseRows?.hasOpen(record) === true) return false;
  const last = database.statusTransitions.get(treeKeyOf(record.tenantId, record.threadId))?.at(-1);
  if (last === undefined || isFrozen(fence)) return false;
  return PARKED.includes(last.toStatus) || UNPARKING.includes(last.trigger);
}

/** `ChildExecutionQueueRepository.countDemand`. */
export function childDemandIn(
  database: InMemoryDatabase,
  now: Date,
  query: DemandQuery,
): ChildDemandCounts {
  const records = demandRecordsOf(database);
  const movable = [...database.childQueue.values()].filter(
    (child) =>
      (query.buildId === undefined || child.buildId === query.buildId) &&
      isMovable(fenceOf(database, child)),
  );
  const running = movable.filter((child) => {
    if (child.status !== ExecutionRecordStatus.Running) return false;
    const root = records.recordOf(child);
    // a root nobody continues waits for no child
    return (
      root?.status === ExecutionRecordStatus.Running &&
      isAsked(records, child, root, { workflows: query.workflows }) &&
      !isRootRefused(database, root, query, now)
    );
  });
  const leaseRow = (child: (typeof running)[number]) =>
    leaseOf(database, child.tenantId, child.executionId);
  return {
    queued: waitingIn(database, WakeRefusalKind.QueuedChild, now, query).length,
    unleasedRunning: running.filter((child) => isFree(leaseRow(child), now)).length,
    clusterLeased: running
      .filter((child) => isMirrored(leaseRow(child)))
      .map(({ tenantId, executionId }) => ({ tenantId, rootExecutionId: executionId })),
  };
}

const AT_WORK: readonly string[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
];

const isUnsentReplacement = (pause: PauseRecord, askedBefore: Date): boolean =>
  !pause.isSent && pause.reassignedFrom !== undefined && isBefore(pause.askedAt, askedBefore);

/** A pending pause as the timers meet it at `now`. */
interface PendingAt {
  readonly pause: PauseRecord;
  readonly fence: TreeFenceRow | undefined;
  readonly isResting: boolean;
  readonly now: Date;
}

const isPast = (at: Date | undefined, now: Date): boolean =>
  at !== undefined && isAtOrBefore(at, now);

/** What each timer acts on. */
const PENDING_DUE: readonly (readonly [WakeRefusalKind, (at: PendingAt) => boolean])[] = [
  [
    WakeRefusalKind.Expiry,
    ({ pause, fence, isResting, now }) =>
      isPast(pause.expiresAt, now) && isResting && !isFrozen(fence),
  ],
  [
    WakeRefusalKind.Reminder,
    ({ pause, fence, now }) => isPast(pause.remindAt, now) && fence?.hold === undefined,
  ],
  [
    WakeRefusalKind.Poll,
    ({ pause, fence, now }) => isPollDueAt(pause, now) && !isFrozen(fence) && !isEnding(fence),
  ],
  [
    WakeRefusalKind.Resend,
    ({ pause, now }) => isUnsentReplacement(pause, new Date(now.getTime() - RESEND_WAIT)),
  ],
];

/** `PausedExecutionRepository.countDueActions` over the pauses of the in-memory pause store. */
export function dueActionsIn(
  database: InMemoryDatabase,
  pauses: readonly PauseRecord[],
  now: Date,
  query: DemandQuery,
): number {
  const records = demandRecordsOf(database);
  const isActive = (pause: PauseRecord): boolean => {
    const isResolved = pause.status === PauseStatus.Resolved;
    if (pause.status !== PauseStatus.Pending && !isResolved) return false;
    const record = records.recordOf(pause);
    const fence = fenceOf(database, pause);
    if (record === undefined || isErased(fence) || !isAsked(records, pause, record, query))
      return false;
    if (!AT_WORK.includes(record.status)) return !isRootRefused(database, record, query, now);
    const isResting = isIn(record, ExecutionRecordStatus.Paused);
    const isLeft = (kind: WakeRefusalKind): boolean =>
      isRefused(database, { kind, tenantId: pause.tenantId, rowId: pause.pauseId }, query, now);
    if (isResolved)
      return isResting && !isFrozen(fence) && !isRootRefused(database, record, query, now);
    const at = { pause, fence, isResting, now };
    return PENDING_DUE.some(([kind, isDue]) => isDue(at) && !isLeft(kind));
  };
  const notices = waitingIn(database, WakeRefusalKind.Notice, now, query);
  return pauses.filter(isActive).length + notices.length;
}

/** `ExecutionLeaseRepository.countUnfinishedErasures`. */
export const unfinishedErasuresIn = (database: InMemoryDatabase, now: Date): number =>
  [...database.erasureJobs.values()].filter(
    ({ job, leaseUntil }) =>
      isUnfinishedErasure(job.status) &&
      leaseUntil <= now.getTime() &&
      !isRefused(
        database,
        { kind: WakeRefusalKind.Erasure, tenantId: job.selector.tenantId, rowId: job.jobId },
        {},
        now,
      ),
  ).length;

/** `countUnleasedRunningRoots` over `database`, whose root records are from now on read from the Turn store beside it. */
export function countingUnleasedRoots(
  database: InMemoryDatabase,
  clock: Pick<Clock, "now">,
  { onDatabase }: Pick<TurnStore, "onDatabase">,
): (query?: DemandQuery) => Promise<UnleasedRootCounts> {
  if (onDatabase !== undefined) database.demandRecords = demandRecordsOn(onDatabase);
  return (query = {}) => stepOf(() => unleasedRootsIn(database, clock.now(), query));
}
