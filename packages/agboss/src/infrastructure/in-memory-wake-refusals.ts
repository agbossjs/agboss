import type { InMemoryDatabase } from "./in-memory-database.js";
import { treeKeyOf } from "./in-memory-database.js";
import { isUnfinishedErasure } from "./execution-erasure.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import type { DemandQuery } from "./wake-demand.js";
import {
  noticeRowId,
  refusalWaitOf,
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

/** What the row is now: `undefined` when it is gone. */
export function versionIn(database: InMemoryDatabase, row: WakeRow): string | undefined {
  const { kind, tenantId, rowId } = row;
  const key = treeKeyOf(tenantId, rowId);
  const pause = () =>
    database.pauseRows?.pauses().find((one) => one.tenantId === tenantId && one.pauseId === rowId);
  const mailbox = () =>
    database.pauseRows
      ?.mailboxes()
      .find(
        (box) => box.tenantId === tenantId && noticeRowId(box.pauseId, box.recipient) === rowId,
      );
  switch (kind) {
    case WakeRefusalKind.Root:
    case WakeRefusalKind.Ending:
      return String(database.executionLeases.get(key)?.lease.token ?? 0);
    case WakeRefusalKind.QueuedRoot:
      return msOf(database.rootQueue.get(key)?.queuedAt);
    case WakeRefusalKind.QueuedChild:
      return msOf(database.childQueue.get(key)?.queuedAt);
    case WakeRefusalKind.Expiry:
      return msOf(pause()?.expiresAt);
    case WakeRefusalKind.Reminder:
      return msOf(pause()?.remindAt);
    case WakeRefusalKind.Poll:
      return msOf(pause()?.nextPollAt);
    case WakeRefusalKind.Resend:
      return msOf(pause()?.askedAt);
    case WakeRefusalKind.Notice:
      return msOf(mailbox()?.headWrittenAt);
    case WakeRefusalKind.Erasure: {
      const job = database.erasureJobs.get(rowId)?.job;
      return job === undefined || !isUnfinishedErasure(job.status) ? undefined : String(job.epoch);
    }
  }
}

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

/** `ExecutionLeaseRepository.refuseWake`. */
export function refusedIn(database: InMemoryDatabase, refusal: WakeRefusal, now: Date): boolean {
  if (versionIn(database, refusal) !== refusal.version) return false;
  const { wait, versionBefore, ...mark } = refusal;
  const key = keyOf(refusal, refusal.application, refusal.build?.buildId);
  const known = database.wakeRefusals.get(key);
  const isSame =
    known !== undefined &&
    (known.version === refusal.version || known.version === versionBefore) &&
    known.build?.buildSequence === refusal.build?.buildSequence;
  if (isSame && known.nextAttemptAt > now.getTime()) {
    database.wakeRefusals.set(key, { ...known, version: refusal.version });
    return true;
  }
  const attempts = isSame ? known.attempts + 1 : 1;
  const nextAttemptAt = now.getTime() + refusalWaitOf(attempts, wait);
  database.wakeRefusals.set(key, { ...mark, attempts, nextAttemptAt });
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
