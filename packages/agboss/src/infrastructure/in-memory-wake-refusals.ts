import type { InMemoryDatabase } from "./in-memory-database.js";
import { treeKeyOf } from "./in-memory-database.js";
import { isUnfinishedErasure } from "./execution-erasure.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { PauseRecord } from "./pause-record.js";
import type { DemandQuery } from "./wake-demand.js";
import {
  noticeRowId,
  refusalOver,
  WakeRefusalKind,
  type RefusedWork,
  type WakeRefusal,
  type WakeRow,
} from "./wake-refusals.js";

/** The refusals (#786) of the in-memory lease store: the rules of `sqlite/sqlite-wake-refusals.ts` over `InMemoryDatabase`. */

/** A mark as it is kept. */
export interface StoredRefusal extends Omit<WakeRefusal, "wait" | "versionBefore"> {
  readonly attempts: number;
  readonly nextAttemptAt: number;
}

const keyOf = (row: WakeRow, application: string, buildId: string | undefined): string =>
  [row.kind, row.tenantId, row.rowId, application, buildId ?? ""].join("\u0000");

const msOf = (at: Date | undefined): string | undefined =>
  at === undefined ? undefined : String(at.getTime());

type VersionOf = (database: InMemoryDatabase, row: WakeRow) => string | undefined;

const ofLease: VersionOf = (database, { tenantId, rowId }) =>
  String(database.executionLeases.get(treeKeyOf(tenantId, rowId))?.lease.token ?? 0);

/** The version of a pause's work: the time it is due at. */
const ofPause =
  (timeOf: (pause: PauseRecord) => Date | undefined): VersionOf =>
  (database, { tenantId, rowId }) => {
    const pause = database.pauseRows
      ?.pauses()
      .find((one) => one.tenantId === tenantId && one.pauseId === rowId);
    return pause === undefined ? undefined : msOf(timeOf(pause));
  };

const VERSION_OF: Readonly<Record<WakeRefusalKind, VersionOf>> = {
  [WakeRefusalKind.Root]: ofLease,
  [WakeRefusalKind.Ending]: ofLease,
  [WakeRefusalKind.QueuedRoot]: (database, { tenantId, rowId }) =>
    msOf(database.rootQueue.get(treeKeyOf(tenantId, rowId))?.queuedAt),
  [WakeRefusalKind.QueuedChild]: (database, { tenantId, rowId }) =>
    msOf(database.childQueue.get(treeKeyOf(tenantId, rowId))?.queuedAt),
  [WakeRefusalKind.Expiry]: ofPause((pause) => pause.expiresAt),
  [WakeRefusalKind.Reminder]: ofPause((pause) => pause.remindAt),
  [WakeRefusalKind.Poll]: ofPause((pause) => pause.nextPollAt),
  [WakeRefusalKind.Resend]: ofPause((pause) => pause.askedAt),
  [WakeRefusalKind.Notice]: (database, { tenantId, rowId }) =>
    msOf(
      database.pauseRows
        ?.mailboxes()
        .find(
          (box) => box.tenantId === tenantId && noticeRowId(box.pauseId, box.recipient) === rowId,
        )?.headWrittenAt,
    ),
  [WakeRefusalKind.Erasure]: (database, { rowId }) => {
    const job = database.erasureJobs.get(rowId)?.job;
    return job === undefined || !isUnfinishedErasure(job.status) ? undefined : String(job.epoch);
  },
};

/** What the row is now: `undefined` when it is gone. */
export const versionIn = (database: InMemoryDatabase, row: WakeRow): string | undefined =>
  VERSION_OF[row.kind](database, row);

/** Whether the mark's build has the rank it refused with. */
const hasRank = (database: InMemoryDatabase, { application, build }: StoredRefusal): boolean =>
  build !== undefined &&
  database.demandRecords?.sequenceOf(application, build.buildId) === build.buildSequence;

/** Whether a mark hides `row` from the asked pool at `now`. */
export function isRefused(
  database: InMemoryDatabase,
  row: WakeRow,
  { buildId, primaryBuildId }: DemandQuery,
  now: Date,
): boolean {
  if (database.wakeRefusals.size === 0) return false;
  const own = buildId ?? primaryBuildId;
  const version = versionIn(database, row);
  return [...database.wakeRefusals.values()].some(
    (mark) =>
      mark.kind === row.kind &&
      mark.tenantId === row.tenantId &&
      mark.rowId === row.rowId &&
      mark.version === version &&
      mark.nextAttemptAt > now.getTime() &&
      (mark.build === undefined || (mark.build.buildId === own && hasRank(database, mark))),
  );
}

const markOf = (refusal: WakeRefusal): Omit<StoredRefusal, "attempts" | "nextAttemptAt"> => {
  const { kind, tenantId, rowId, rootExecutionId, application, build, version, reason } = refusal;
  return { kind, tenantId, rowId, rootExecutionId, application, build, version, reason };
};

/** `ExecutionLeaseRepository.refuseWake`. */
export function refusedIn(database: InMemoryDatabase, refusal: WakeRefusal, now: Date): boolean {
  if (versionIn(database, refusal) !== refusal.version) return false;
  const key = keyOf(refusal, refusal.application, refusal.build?.buildId);
  const known = database.wakeRefusals.get(key);
  const { isKept, attempts, nextAttemptAt } = refusalOver(
    known && { ...known, buildSequence: known.build?.buildSequence ?? 0 },
    refusal,
    now.getTime(),
  );
  const written =
    isKept &&
    // Stryker disable next-line ConditionalExpression: known is always defined when isKept is true
    known !== undefined
      ? { ...known, version: refusal.version }
      : markOf(refusal);
  database.wakeRefusals.set(key, { ...written, attempts, nextAttemptAt });
  return true;
}

/** `ExecutionLeaseRepository.countRefusedWork`. */
export function refusedWorkIn(database: InMemoryDatabase, now: Date): readonly RefusedWork[] {
  const counts = new Map<
    string,
    { kind: RefusedWork["kind"]; reason: RefusedWork["reason"]; rows: Set<string> }
  >();
  for (const mark of database.wakeRefusals.values()) {
    if (mark.nextAttemptAt <= now.getTime() || versionIn(database, mark) !== mark.version) continue;
    const { kind, reason, tenantId, rowId } = mark;
    const count = counts.get(`${kind}\u0000${reason}`) ?? { kind, reason, rows: new Set<string>() };
    counts.set(`${kind}\u0000${reason}`, count);
    // a row that two builds refused is one piece of work
    count.rows.add(treeKeyOf(tenantId, rowId));
  }
  return [...counts.values()].map(({ kind, reason, rows }) => ({ kind, reason, count: rows.size }));
}

/** `ExecutionLeaseRepository.sweepWakeRefusals`. */
export function sweptRefusalsIn(database: InMemoryDatabase): number {
  const isKept = (mark: StoredRefusal): boolean =>
    versionIn(database, mark) === mark.version &&
    (mark.build === undefined ||
      database.demandRecords?.sequenceOf(mark.application, mark.build.buildId) !== undefined);
  return forgotten(database, (mark) => !isKept(mark));
}

function forgotten(database: InMemoryDatabase, isGone: (mark: StoredRefusal) => boolean): number {
  let removed = 0;
  for (const [key, mark] of database.wakeRefusals)
    if (isGone(mark) && database.wakeRefusals.delete(key)) removed += 1;
  return removed;
}

/** The marks of a tree that ended or was erased. */
export const forgetTreeRefusalsIn = (database: InMemoryDatabase, tree: ExecutionTree): void => {
  forgotten(
    database,
    (mark) => mark.tenantId === tree.tenantId && mark.rootExecutionId === tree.rootExecutionId,
  );
};

/** The marks of an erasure that ended. */
export const forgetErasureRefusalsIn = (database: InMemoryDatabase, jobId: string): void => {
  forgotten(database, (mark) => mark.kind === WakeRefusalKind.Erasure && mark.rowId === jobId);
};
