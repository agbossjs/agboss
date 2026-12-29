import { RecordEnd } from "./record-end.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { StatusLog } from "./status-log.js";
import { recordTransitionOf, type StatusContext } from "./status-transition.js";
import { storedTextOf, toTurn } from "./schema.js";
import { checkedThread } from "./threads.js";
import type {
  ErasedWriteGuard,
  ExpectedThread,
  NewTurn,
  Turn,
  TurnOutcome,
  TurnStore,
  TurnTree,
} from "./types.js";
import type { TurnStatus } from "./types.js";
import { inWriteTransaction } from "./write-transaction.js";

/** The current time (the application's clock, given by the caller). */
type Now = () => Date;

const COMPLETE = `UPDATE terns SET replyWith = ?, status = ?, stop_reason = ?, route = ?, steps = ?,
  cost_usd = ? WHERE id = ?`;

/**
 * A write to a thread's Turn is its activity: what a memory's `ttl` counts from (#1303). The newest write counts, never the last:
 * one by a clock that is behind (another instance's, a shadow replay's at the time of the past run) moves nothing back (#1609).
 */
const TOUCH_THREAD = `UPDATE threads SET last_active_at = max(last_active_at, ?)
  WHERE tenant_id = ? AND id = ? AND is_swept = 0`;
const TOUCH_THREAD_OF_TURN = `UPDATE threads SET last_active_at = max(last_active_at, ?) WHERE (tenant_id, id) =
  (SELECT tenant_id, thread_id FROM terns WHERE id = ?)`;

const outcomeParams = (o: TurnOutcome): SQLInputValue[] => [
  storedTextOf(o.replyWith),
  o.status,
  storedTextOf(o.stopReason),
  JSON.stringify(o.route),
  JSON.stringify(o.steps),
  o.costUsd,
];

/** The row of a Turn, and its thread's activity (the caller's transaction holds both). */
function insertTurn(db: DatabaseSync, t: Turn, expected?: ExpectedThread): void {
  if (expected !== undefined) checkedThread(db, t, expected);
  // a swept thread (#1303c) takes no record until its owner creates it again: the tombstone is
  // cleared only by `createThread`, which checks the owner
  const { changes } = db.prepare(TOUCH_THREAD).run(t.createdAt, t.tenantId, t.threadId);
  if (Number(changes) !== 1)
    throw new Error("the thread was swept: its owner restarts it by creating it again");
  db.prepare(
    `INSERT INTO terns (id, thread_id, bundle, created_at, task, replyWith, status, stop_reason,
         route, steps, cost_usd, prompt_version, model_version, replay_of, config_version,
         config_hash, run_id, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    t.id,
    t.threadId,
    t.workflow,
    t.createdAt,
    storedTextOf(t.task),
    storedTextOf(t.replyWith),
    t.status,
    storedTextOf(t.stopReason),
    JSON.stringify(t.route),
    JSON.stringify(t.steps),
    t.costUsd,
    t.promptVersion,
    t.modelVersion,
    t.replayOf,
    t.configVersion,
    t.configHash,
    t.runId,
    t.tenantId,
  );
}

/** The latest record a run of the tenant wrote (#808), read inside the caller's transaction; none for a record with no run. */
function runRecordOf(db: DatabaseSync, tenantId: string, runId: string | null): Turn | undefined {
  if (runId === null) return undefined;
  const row = db
    .prepare("SELECT * FROM terns WHERE tenant_id = ? AND run_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(tenantId, runId);
  return row === undefined ? undefined : toTurn(row);
}

/** The thread of a Turn, read inside the caller's transaction (the history is the thread's). */
const ThreadOfTurn = z.object({ tenant_id: z.string(), thread_id: z.string() });

/**
 * The status change a write of `status` makes, appended to the thread's history in the write's own
 * transaction (#1341d): a crash between the status and its row is impossible.
 */
function appendedStatus(
  log: StatusLog,
  now: Now,
  thread: { readonly tenantId: string; readonly threadId: string },
  status: TurnStatus,
  context: StatusContext | undefined,
): void {
  const next = recordTransitionOf(thread, status, log.lastOf(thread), context);
  if (next !== undefined) log.appended(next, now());
}

/** The thread a Turn belongs to, by its id. */
function threadOfTurn(
  db: DatabaseSync,
  id: string,
): { readonly tenantId: string; readonly threadId: string } | undefined {
  const row = db.prepare("SELECT tenant_id, thread_id FROM terns WHERE id = ?").get(id);
  if (row === undefined) return undefined;
  const parsed = ThreadOfTurn.parse(row);
  return { tenantId: parsed.tenant_id, threadId: parsed.thread_id };
}

const TreeOfTurn = z.object({
  tenant_id: z.string(),
  run_id: z.string().nullable(),
  status: z.string(),
});

/** The statuses of a Turn whose run is not over: an end is written over these only (#1850). */
const UNDER_WAY: readonly string[] = ["running", "paused", "queued"] satisfies TurnStatus[];

/** Why an end of a Turn is refused: its tree is one `isRefused` answers for (none without a run), or it ended already (#1850). */
function refusalOf(
  db: DatabaseSync,
  id: string,
  isRefused: (tree: TurnTree) => boolean,
): RecordEnd | undefined {
  const row = db.prepare("SELECT tenant_id, run_id, status FROM terns WHERE id = ?").get(id);
  if (row === undefined) return undefined;
  const { tenant_id: tenantId, run_id: rootExecutionId, status } = TreeOfTurn.parse(row);
  if (rootExecutionId !== null && isRefused({ tenantId, rootExecutionId }))
    return RecordEnd.LeaseLost;
  return UNDER_WAY.includes(status) ? undefined : RecordEnd.AlreadyEnded;
}

/**
 * The writes that end a Turn, conditional on its tree's marks (#1341b) and on the lease of the one that ends it (#1850): the
 * tree is asked for inside the write's own transaction — a mark and a take of the lease are written in transactions of their own
 * on the same backend —, so they serialize: a finish never lands over a mark, and no end over an end or for a holder that lost.
 */
export function endingWrites(
  db: DatabaseSync,
  now: Now,
  log: StatusLog,
): Pick<TurnStore, "completeUnlessInterrupted" | "completeUnderLease"> {
  const ended: TurnStore["completeUnderLease"] = (id, o, context, lease, isRefused) =>
    Promise.resolve(
      inWriteTransaction(db, () => {
        const refusal = refusalOf(db, id, (tree) => isRefused?.(tree, lease) === true);
        if (refusal !== undefined) return refusal;
        db.prepare(COMPLETE).run(...outcomeParams(o), id);
        db.prepare(TOUCH_THREAD_OF_TURN).run(now().toISOString(), id);
        const thread = threadOfTurn(db, id);
        if (thread !== undefined) appendedStatus(log, now, thread, o.status, context);
        return RecordEnd.Written;
      }),
    );
  return {
    completeUnderLease: ended,
    completeUnlessInterrupted: async (...finish) => (await ended(...finish)) === RecordEnd.Written,
  };
}

/** Refuses a Turn of an erased tree, first in its insert's transaction; a Turn of no run has no tree. */
function refuseErasedRun(refuseErased: ErasedWriteGuard, turn: NewTurn, writer: string): void {
  if (turn.runId === null) return;
  refuseErased({ tenantId: turn.tenantId, rootExecutionId: turn.runId }, writer);
}

/**
 * Appending a Turn and completing it — unconditionally, or only from an expected status (#265 S66 h). An append is refused
 * for a tree that was erased (`refuseErased`, first in the transaction, #1471); a completion changes the row that is there and
 * writes nothing without one, so it brings nothing back.
 */
export function turnWrites(
  db: DatabaseSync,
  now: Now,
  log: StatusLog,
  refuseErased: ErasedWriteGuard,
): Pick<TurnStore, "append" | "complete" | "completeIfStatus"> {
  return {
    complete: (id, o, context) => {
      inWriteTransaction(db, () => {
        db.prepare(COMPLETE).run(...outcomeParams(o), id);
        db.prepare(TOUCH_THREAD_OF_TURN).run(now().toISOString(), id);
        const thread = threadOfTurn(db, id);
        if (thread !== undefined) appendedStatus(log, now, thread, o.status, context);
      });
      return Promise.resolve();
    },
    // one transaction: atomic, also between two connections to one file
    completeIfStatus: (id, expected, o, context) => {
      const isDone = inWriteTransaction(db, () => {
        const { changes } = db
          .prepare(`${COMPLETE} AND status = ?`)
          .run(...outcomeParams(o), id, expected);
        if (Number(changes) !== 1) return false;
        db.prepare(TOUCH_THREAD_OF_TURN).run(now().toISOString(), id);
        const thread = threadOfTurn(db, id);
        if (thread !== undefined) appendedStatus(log, now, thread, o.status, context);
        return true;
      });
      return Promise.resolve(isDone);
    },
    // in a promise's executor: a refused write (a swept thread, an erased tree) rejects, never throws at the call
    append: (turn, context, expected) =>
      new Promise<Turn>((resolve) => {
        const t: Turn = { ...turn, id: randomUUID(), createdAt: now().toISOString() };
        inWriteTransaction(db, () => {
          refuseErasedRun(refuseErased, t, "append");
          insertTurn(db, t, expected);
          appendedStatus(log, now, t, t.status, context);
        });
        resolve(t);
      }),
  };
}

/**
 * `appendIfRunAbsent` (#1614): a run's record written once, whoever of the ingress and the worker comes first — never for a
 * tree that was erased (`refuseErased`, first in the transaction): a late writer brings back no record of it.
 */
export function appendOnceWrites(
  db: DatabaseSync,
  now: Now,
  log: StatusLog,
  refuseErased: ErasedWriteGuard,
): Pick<TurnStore, "appendIfRunAbsent"> {
  return {
    // the check and the insert are one write transaction: of two instances exactly one inserts
    appendIfRunAbsent: (turn, context) =>
      new Promise((resolve) => {
        resolve(
          inWriteTransaction(db, () => {
            refuseErasedRun(refuseErased, turn, "appendIfRunAbsent");
            const found = runRecordOf(db, turn.tenantId, turn.runId);
            if (found !== undefined) return { turn: found, isNew: false };
            const t: Turn = { ...turn, id: randomUUID(), createdAt: now().toISOString() };
            insertTurn(db, t);
            appendedStatus(log, now, t, t.status, context);
            return { turn: t, isNew: true };
          }),
        );
      }),
  };
}
