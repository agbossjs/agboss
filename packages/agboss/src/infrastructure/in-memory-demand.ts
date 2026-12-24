import { CLUSTER_LEASE_EXPIRY } from "./cluster-lease-types.js";
import { ExecutionRecordStatus } from "./execution-record-status.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import {
  treeKeyOf,
  type ExecutionLeaseRow,
  type InMemoryDatabase,
  type TreeFenceRow,
} from "./in-memory-database.js";
import type { DemandRecord, DemandRecords } from "./in-memory-demand-records.js";
import type { StoredMailbox } from "./pause-mailboxes.js";
import { isDueAt } from "./pause-mailboxes.js";
import { isPollDueAt } from "./pause-poll-transitions.js";
import { PauseStatus, type PauseRecord } from "./pause-record.js";
import { isAtOrBefore, isBefore } from "./instants.js";
import type { ChildDemandCounts, DemandQuery, UnleasedRootCounts } from "./wake-demand.js";
import { RESEND_WAIT, START_WAIT } from "./wake-demand-waits.js";
import { isUnfinishedErasure } from "./execution-erasure.js";
import { isRefused } from "./in-memory-wake-refusals.js";
import { noticeRowId, WakeRefusalKind } from "./wake-refusals.js";
import { StatusTrigger, ThreadStatus } from "../turns/index.js";

const isIn = ({ status }: DemandRecord, one: string): boolean => status === one;

/**
 * The wake demand (#786) of the in-memory defaults: the same rules as `sqlite/sqlite-wake-demand.ts`, over the maps of
 * `InMemoryDatabase` and the records its record store shows (`demandRecords`).
 */

const isFrozen = (fence: TreeFenceRow | undefined): boolean =>
  fence?.externalPause !== undefined || fence?.hold !== undefined;
/** A cancel or a stop ends a tree whatever freezes it. */
const isEnding = (fence: TreeFenceRow | undefined): boolean =>
  fence?.cancelRequestedAt !== undefined || fence?.stopMode !== undefined;
const isErased = (fence: TreeFenceRow | undefined): boolean => fence?.erasedAt !== undefined;
const isMovable = (fence: TreeFenceRow | undefined): boolean =>
  !isErased(fence) && (!isFrozen(fence) || isEnding(fence));
/** A root whose record says `running` under an operator's pause: a worker writes that it rests. A held one is the hold policy's. */
const isRootMovable = (fence: TreeFenceRow | undefined): boolean =>
  !isErased(fence) && (fence?.hold === undefined || isEnding(fence));

const isMirrored = (row: ExecutionLeaseRow | undefined): boolean =>
  row?.released === false && row.lease.expiresAt.getTime() === CLUSTER_LEASE_EXPIRY.getTime();
const isRetired = (row: ExecutionLeaseRow | undefined): boolean => row?.isRetired === true;
/** Whether an acquire gets the lease at `now`. */
const isFree = (row: ExecutionLeaseRow | undefined, now: Date): boolean =>
  row === undefined ||
  (!isRetired(row) && (row.released || isAtOrBefore(row.lease.expiresAt, now)));

/** The records the in-memory record store shows; a database without one cannot count: rejected, never 0. */
export function demandRecordsOf(database: InMemoryDatabase): DemandRecords {
  const records = database.demandRecords;
  if (records === undefined)
    throw new Error(
      "the in-memory stores cannot count the wake demand: no in-memory record store shares their database",
    );
  return records;
}

const fenceOf = (database: InMemoryDatabase, tree: ExecutionTree): TreeFenceRow | undefined =>
  database.treeFences.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
const leaseOf = (
  database: InMemoryDatabase,
  tenantId: string,
  executionId: string,
): ExecutionLeaseRow | undefined => database.executionLeases.get(treeKeyOf(tenantId, executionId));

/** Whether `query` asks for the tree; `record`: its root's, `undefined` when it has none and is asked for all the same. */
export function isAsked(
  records: DemandRecords,
  tree: ExecutionTree,
  record: DemandRecord | undefined,
  { buildId, workflows }: DemandQuery,
): boolean {
  if (record !== undefined && workflows !== undefined && !workflows.includes(record.workflow))
    return false;
  return buildId === undefined || records.buildOf(tree) === buildId;
}

/** Whether a worker has refused the root (#786), as work to continue or as an end to make. */
function isRootRefused(
  database: InMemoryDatabase,
  { tenantId, rootExecutionId }: ExecutionTree,
  query: DemandQuery,
  now: Date,
): boolean {
  const isEnd = isEnding(fenceOf(database, { tenantId, rootExecutionId }));
  const kind = isEnd ? WakeRefusalKind.Ending : WakeRefusalKind.Root;
  return isRefused(database, { kind, tenantId, rowId: rootExecutionId }, query, now);
}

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
  if (database.hasOpenPause?.(record) === true) return false;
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
    return (
      root?.status === ExecutionRecordStatus.Running &&
      isAsked(records, child, root, { workflows: query.workflows })
    );
  });
  const leaseRow = (child: (typeof running)[number]) =>
    leaseOf(database, child.tenantId, child.executionId);
  return {
    queued: movable.filter((child) => child.status === ExecutionRecordStatus.Queued).length,
    unleasedRunning: running.filter((child) => isFree(leaseRow(child), now)).length,
    clusterLeased: running
      .filter((child) => isMirrored(leaseRow(child)))
      .map(({ tenantId, executionId }) => ({ tenantId, rootExecutionId: executionId })),
  };
}

/** Whether a queued root pinned to `target` is one the asked pool takes. */
const isOfLine = (target: string | undefined, { buildId, primaryBuildId }: DemandQuery): boolean =>
  buildId === undefined
    ? primaryBuildId === undefined || target === undefined || target === primaryBuildId
    : target === buildId;

/** `RootExecutionQueueRepository.countDemand`. */
export function rootDemandIn(database: InMemoryDatabase, now: Date, query: DemandQuery): number {
  const records = demandRecordsOf(database);
  const claimedBefore = new Date(now.getTime() - START_WAIT);
  return [...database.rootQueue.values()].filter((row) => {
    if (row.payload === null || row.isShadowDryRun === true) return false;
    if (!isOfLine(row.targetBuildId, query)) return false;
    const queued = {
      kind: WakeRefusalKind.QueuedRoot,
      tenantId: row.tenantId,
      rowId: row.executionId,
    };
    if (isRefused(database, queued, query, now)) return false;
    if (row.status === ExecutionRecordStatus.Queued) return true;
    if (row.status !== ExecutionRecordStatus.Running || row.claimedAt === undefined) return false;
    const { tenantId, executionId } = row;
    const root = records.recordOf({ tenantId, rootExecutionId: executionId });
    const isBegun = root !== undefined && !isIn(root, ExecutionRecordStatus.Queued);
    return isAtOrBefore(row.claimedAt, claimedBefore) && !isBegun;
  }).length;
}

const AT_WORK: readonly string[] = [
  ExecutionRecordStatus.Queued,
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
];

const isUnsentReplacement = (pause: PauseRecord, askedBefore: Date): boolean =>
  !pause.isSent && pause.reassignedFrom !== undefined && isBefore(pause.askedAt, askedBefore);

/** Whether a timer has something to do with a pending pause at `now`. */
function isPendingDue(
  pause: PauseRecord,
  fence: TreeFenceRow | undefined,
  isResting: boolean,
  now: Date,
  isLeft: (kind: WakeRefusalKind) => boolean,
): boolean {
  const isPast = (at: Date | undefined): boolean => at !== undefined && isAtOrBefore(at, now);
  return (
    (isPast(pause.expiresAt) && isResting && !isFrozen(fence) && !isLeft(WakeRefusalKind.Expiry)) ||
    (isPast(pause.remindAt) && fence?.hold === undefined) ||
    (isPollDueAt(pause, now) &&
      !isFrozen(fence) &&
      !isEnding(fence) &&
      !isLeft(WakeRefusalKind.Poll)) ||
    (isUnsentReplacement(pause, new Date(now.getTime() - RESEND_WAIT)) &&
      !isLeft(WakeRefusalKind.Resend))
  );
}

/** `PausedExecutionRepository.countDueActions` over the pauses and the mailboxes of the in-memory pause store. */
export function dueActionsIn(
  database: InMemoryDatabase,
  book: { readonly pauses: readonly PauseRecord[]; readonly mailboxes: readonly StoredMailbox[] },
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
    if (!AT_WORK.includes(record.status)) return true;
    const isResting = isIn(record, ExecutionRecordStatus.Paused);
    const isLeft = (kind: WakeRefusalKind): boolean =>
      isRefused(database, { kind, tenantId: pause.tenantId, rowId: pause.pauseId }, query, now);
    if (isResolved) return isResting && !isFrozen(fence);
    return isPendingDue(pause, fence, isResting, now, isLeft);
  };
  const pauseOf = new Map(
    book.pauses.map((pause) => [treeKeyOf(pause.tenantId, pause.pauseId), pause]),
  );
  const isTold = (box: StoredMailbox): boolean => {
    if (!isDueAt(box, now)) return false;
    const rowId = noticeRowId(box.pauseId, box.recipient);
    const notice = { kind: WakeRefusalKind.Notice, tenantId: box.tenantId, rowId };
    if (isRefused(database, notice, query, now)) return false;
    const pause = pauseOf.get(treeKeyOf(box.tenantId, box.pauseId));
    if (pause === undefined) return query.buildId === undefined;
    return (
      !isErased(fenceOf(database, pause)) && isAsked(records, pause, records.recordOf(pause), query)
    );
  };
  return book.pauses.filter(isActive).length + book.mailboxes.filter(isTold).length;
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
