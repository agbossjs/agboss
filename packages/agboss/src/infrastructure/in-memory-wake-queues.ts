import { ExecutionRecordStatus } from "./execution-record-status.js";
import { byBytes } from "./text-order.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";
import {
  demandRecordsOf,
  fenceOf,
  isAsked,
  isErased,
  isIn,
  isMovable,
} from "./in-memory-wake-clauses.js";
import { isRefused, versionIn } from "./in-memory-wake-refusals.js";
import { isAtOrBefore } from "./instants.js";
import { isDueAt } from "./pause-mailboxes.js";
import type { DemandQuery } from "./wake-demand.js";
import { START_WAIT } from "./wake-demand-waits.js";
import {
  noticeRowId,
  WakeRefusalKind,
  type WaitingKind,
  type WaitingPage,
  type WaitingRow,
} from "./wake-refusals.js";

/** The rows that wait for a claimer (#786), counted and listed: the rules of `sqlite/sqlite-wake-queues.ts`. */

type Found = Omit<WaitingRow, "kind" | "version">;

/** Whether a queued root pinned to `target` is one the asked pool takes. */
const isOfLine = (target: string | undefined, { buildId, primaryBuildId }: DemandQuery): boolean =>
  buildId === undefined
    ? primaryBuildId === undefined || target === undefined || target === primaryBuildId
    : target === buildId;

/** What waits, and what a claimer died with before it began; never a shadow (#1665). */
function queuedRootsIn(database: InMemoryDatabase, now: Date, query: DemandQuery): Found[] {
  const records = demandRecordsOf(database);
  const claimedBefore = new Date(now.getTime() - START_WAIT);
  return [...database.rootQueue.values()]
    .filter((row) => {
      if (row.payload === null || row.isShadowDryRun === true) return false;
      if (!isOfLine(row.targetBuildId, query)) return false;
      if (row.status === ExecutionRecordStatus.Queued) return true;
      if (row.status !== ExecutionRecordStatus.Running || row.claimedAt === undefined) return false;
      const { tenantId, executionId } = row;
      const root = records.recordOf({ tenantId, rootExecutionId: executionId });
      const isBegun = root !== undefined && !isIn(root, ExecutionRecordStatus.Queued);
      return isAtOrBefore(row.claimedAt, claimedBefore) && !isBegun;
    })
    .map(({ tenantId, executionId }) => ({
      tenantId,
      rowId: executionId,
      rootExecutionId: executionId,
    }));
}

const queuedChildrenIn = (database: InMemoryDatabase, _now: Date, query: DemandQuery): Found[] =>
  [...database.childQueue.values()]
    .filter(
      (child) =>
        child.status === ExecutionRecordStatus.Queued &&
        (query.buildId === undefined || child.buildId === query.buildId) &&
        isMovable(fenceOf(database, child)),
    )
    .map(({ tenantId, executionId, rootExecutionId }) => ({
      tenantId,
      rowId: executionId,
      rootExecutionId,
    }));

/** A notice outlives its root's record: with none it is nobody else's. */
function dueNoticesIn(database: InMemoryDatabase, now: Date, query: DemandQuery): Found[] {
  const { pauseRows } = database;
  // Stryker disable next-line ArrayDeclaration: waitingIn reads versionIn which returns undefined when pauseRows is undefined, dropping any string sentinel
  if (pauseRows === undefined) return [];
  const records = demandRecordsOf(database);
  const pauses = new Map(
    pauseRows.pauses().map((pause) => [treeKeyOf(pause.tenantId, pause.pauseId), pause]),
  );
  return pauseRows.mailboxes().flatMap((box) => {
    // Stryker disable next-line ArrayDeclaration: waitingIn drops any string sentinel because no mailbox matches undefined tenantId and rowId
    if (!isDueAt(box, now)) return [];
    const { tenantId, pauseId, recipient } = box;
    const pause = pauses.get(treeKeyOf(tenantId, pauseId));
    const isTold =
      pause === undefined
        ? query.buildId === undefined
        : !isErased(fenceOf(database, pause)) &&
          isAsked(records, pause, records.recordOf(pause), query);
    const rootExecutionId = pause?.rootExecutionId ?? "";
    return isTold ? [{ tenantId, rowId: noticeRowId(pauseId, recipient), rootExecutionId }] : [];
  });
}

const WAITING: Readonly<
  Record<WaitingKind, (database: InMemoryDatabase, now: Date, query: DemandQuery) => Found[]>
> = {
  [WakeRefusalKind.QueuedRoot]: queuedRootsIn,
  [WakeRefusalKind.QueuedChild]: queuedChildrenIn,
  [WakeRefusalKind.Notice]: dueNoticesIn,
};

/** The rows of `kind` that wait at `now` for the pool of `query` and that no worker has refused. */
export const waitingIn = (
  database: InMemoryDatabase,
  kind: WaitingKind,
  now: Date,
  query: DemandQuery,
): readonly WaitingRow[] =>
  WAITING[kind](database, now, query).flatMap((found) => {
    const row = { kind, ...found };
    const version = versionIn(database, row);
    return version === undefined || isRefused(database, row, query, now)
      ? []
      : [{ ...row, version }];
  });

/** `RootExecutionQueueRepository.countDemand`. */
export const waitingRootsIn = (database: InMemoryDatabase, now: Date, query: DemandQuery): number =>
  waitingIn(database, WakeRefusalKind.QueuedRoot, now, query).length;

/** `ExecutionLeaseRepository.findWaitingRows`: a page in the order of the rows' keys. */
export function waitingPageIn(
  database: InMemoryDatabase,
  kind: WaitingKind,
  now: Date,
  page: {
    readonly query: DemandQuery;
    readonly limit: number;
    readonly after?: string | undefined;
  },
): WaitingPage {
  const keyOf = (row: WaitingRow): string => treeKeyOf(row.tenantId, row.rowId);
  const rows = waitingIn(database, kind, now, page.query)
    .filter((row) => byBytes(keyOf(row), page.after ?? "") > 0)
    .sort((one, other) => byBytes(keyOf(one), keyOf(other)));
  const items = rows.slice(0, page.limit);
  const last = items.at(-1);
  return rows.length > page.limit && last !== undefined ? { items, next: keyOf(last) } : { items };
}
