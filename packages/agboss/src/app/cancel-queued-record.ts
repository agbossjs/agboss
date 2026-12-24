import { ExecutionError } from "../core/error-families/run-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { isThreadRefusal } from "../run/thread.js";
import type { StatusContext, Turn, TurnOutcome } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";
import { cancelledRecordOutcome } from "./cancelled-run.js";
import type { CancelCommand } from "./cancel-paused.js";
import { InterruptKind, STOPPED_STOP_REASON } from "./interrupt-requests.js";
import { ensuredThread, queuedInputOf, queuedTurnOf } from "./queued-record.js";

/**
 * The record of a root a cancel or a stop took out of the durable queue (#1614), split from `cancel-queued.ts`: ended by
 * compare-and-set from `queued`, and what became of it said truthfully (#1609) — a claimer that stalled before its row was put
 * back and withdrawn may have moved it first.
 */

/** What a withdrawn root's record is: ended (cancelled or stopped), moved by a claimer that runs it, or over without the cancel. */
export type RecordEnd = "ended" | "live" | "over";

const { Queued, Running, Paused, Cancelled, Stopped } = ExecutionRecordStatus;

/** A record's status is text: it may be compared with these. */
const LIVE: readonly string[] = [Queued, Running, Paused];
const QUEUED_TEXT: string = Queued;
const ENDED_EARLY: readonly string[] = [Cancelled, Stopped];

/** What a record's status says of a root somebody asked to end. */
export const endOfStatus = (status: string): RecordEnd => {
  if (LIVE.includes(status)) return "live";
  return ENDED_EARLY.includes(status) ? "ended" : "over";
};

/** The outcome a queued root's record ends with: cancelled, or — for a stop — stopped. */
const endedOutcomeOf = (command: CancelCommand): TurnOutcome => {
  const outcome = cancelledRecordOutcome([], usd(0));
  return command.kind === InterruptKind.Stop
    ? { ...outcome, status: "stopped", stopReason: STOPPED_STOP_REASON }
    : outcome;
};

/** What the thread's status history says of the end: the operator's reason and who asked. */
const contextOf = (command: CancelCommand): StatusContext => ({
  ...(command.reason === undefined ? {} : { reason: command.reason }),
  ...(command.ownerId === undefined ? {} : { actor: command.ownerId }),
});

/**
 * A withdrawn root that keeps no record, and that is its end (#1609): its tree was erased since (an erasure's phase 2), or its
 * thread is another owner's or another workflow's — a worker refuses it the same way, and nothing is written on a thread that is not the root's.
 */
const isEndWithoutRecord = (error: unknown): boolean =>
  error instanceof ExecutionError.Erased || isThreadRefusal(error);

/** A record still `queued` ended by this call; `false` when it is not `queued` any more. */
const endedQueued = (deps: AppDeps, record: Turn, command: CancelCommand): Promise<boolean> =>
  deps.turns.completeIfStatus(record.id, Queued, endedOutcomeOf(command), contextOf(command));

/** The `queued` record ended — or, moved meanwhile, what it is now; one that is gone (erased) has nothing left to run. */
async function endOf(deps: AppDeps, record: Turn, command: CancelCommand): Promise<RecordEnd> {
  if (await endedQueued(deps, record, command)) return "ended";
  const now = (await deps.turns.byIds([record.id]))[0];
  return now === undefined ? "ended" : endOfStatus(now.status);
}

/**
 * The record of a root whose row was withdrawn, ended: the `queued` one moved by compare-and-set, or — the ingress died
 * between the row and the record — a record written already ended (`appendIfRunAbsent`: a late ingress finds it and writes
 * nothing, so it never regresses it to `queued`); one a stalled claimer wrote since the look is ended as the first. A record
 * that claimer moved to `running` first is `live`: the caller asks it to end.
 */
export async function endedRecord(
  deps: AppDeps,
  row: QueuedRootExecution,
  command: CancelCommand,
): Promise<RecordEnd> {
  const record = await deps.turns.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record !== undefined) return endOf(deps, record, command);
  try {
    await ensuredThread(deps, row);
    const queued = await queuedTurnOf(deps, { ...row, input: await queuedInputOf(deps, row) });
    const ended = { ...queued, ...endedOutcomeOf(command) };
    const { turn, isNew } = await deps.turns.appendIfRunAbsent(ended, contextOf(command));
    return isNew ? "ended" : await endOf(deps, turn, command);
  } catch (error) {
    if (!isEndWithoutRecord(error)) throw error;
    return "ended";
  }
}

/**
 * The `queued` record of a root that waits, written when its `enqueue` could not (#1609): before the row is withdrawn, so a cancel
 * that fails or dies past the withdrawal leaves a record a repeated one ends, never an accepted root with no trace at all.
 */
export async function recordBeforeWithdrawal(
  deps: AppDeps,
  row: QueuedRootExecution,
): Promise<void> {
  const record = await deps.turns.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record !== undefined) return;
  try {
    await ensuredThread(deps, row);
    await deps.turns.appendIfRunAbsent(
      await queuedTurnOf(deps, { ...row, input: await queuedInputOf(deps, row) }),
    );
  } catch (error) {
    if (!isEndWithoutRecord(error)) throw error;
  }
}

/** The record of a root with no row left to claim, ended when it still says `queued`; `true` when this call ended it. */
export async function endedLeftover(
  deps: AppDeps,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  command: CancelCommand,
): Promise<boolean> {
  const record = await deps.turns.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
  return record?.status === QUEUED_TEXT && (await endedQueued(deps, record, command));
}
