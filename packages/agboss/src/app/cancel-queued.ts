import { ExecutionError } from "../core/error-families/run-errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../infrastructure/root-execution-queue.repository.js";
import type { StatusContext, Turn, TurnOutcome } from "../turns/index.js";
import { usd } from "../units/index.js";
import type { AppDeps } from "./app-deps.js";
import { cancelledRecordOutcome } from "./cancelled-run.js";
import type { CancelCommand } from "./cancel-paused.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import { InterruptKind, STOPPED_STOP_REASON } from "./interrupt-requests.js";
import type { ThreadKey } from "./live-runs.js";
import { ensuredThread, queuedTurnOf } from "./queued-record.js";
import { isUndecodable, openedQueuedPayload } from "./root-queue-payload.js";

/**
 * `app.cancel` and `app.stop` of the roots that wait in the durable queue (#1614, ADR-0045). A root nobody claimed has run no
 * step, so there is nothing to undo: its row is withdrawn — atomically, a claim and a withdrawal of one row never both win —
 * and its `queued` record ends `cancelled` (`stopped`). A root a worker claimed and did not begin keeps the way a running
 * tree has: the request is written on its tree (the lease row's mark, then the tree key) and the worker, which reads it
 * before its first step, ends the root. An `Ingress` instance does all of this without ever holding a lease.
 */

/** What `app.cancel` and `app.stop` need of the queue besides the tree's marks. */
export interface QueuedInterruptParts extends CancelParts {
  readonly rootQueue: RootExecutionQueueRepository;
}

/** What became of a thread's queued roots: how many were withdrawn here, and how many a worker was left to end. */
export interface QueuedSettlement {
  readonly withdrawn: number;
  readonly requested: number;
}

/** A record's status is text: it may be compared with this. */
const QUEUED: string = ExecutionRecordStatus.Queued;

/** How many of a thread's last records are looked at for its queued roots. */
const RECORDS = 20;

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

/** The input of a withdrawn row's start, for the task line of a record the ingress never wrote; empty when the payload cannot be read. */
async function inputOf(deps: AppDeps, row: QueuedRootExecution): Promise<unknown> {
  try {
    const opened =
      row.payload === null
        ? undefined
        : await openedQueuedPayload(deps.steering.seal, row, row.payload, deps.steering.codec);
    return opened?.input ?? {};
  } catch (error) {
    // a codec this build has no decoder for: the cancel needs no input, only the task line of a record does
    if (isUndecodable(error)) return {};
    throw error;
  }
}

/**
 * A withdrawn root that keeps no record, and that is its end (#1609): its tree was erased since (an erasure's phase 2), or its
 * thread is another owner's — a worker refuses it the same way, and nothing is written on a thread that is not the root's.
 */
const isEndWithoutRecord = (error: unknown): boolean =>
  error instanceof ExecutionError.Erased || error instanceof ExecutionError.ThreadOwnerMismatch;

/**
 * The record of a root whose row was withdrawn, ended: the `queued` one moved by compare-and-set, or — the ingress died
 * between the row and the record — a record written already ended (`appendIfRunAbsent`: a late ingress finds it and writes
 * nothing, so it never regresses it to `queued`); one a stalled claimer wrote since the look is ended as the first.
 */
export async function endedRecord(
  deps: AppDeps,
  row: QueuedRootExecution,
  command: CancelCommand,
): Promise<void> {
  const outcome = endedOutcomeOf(command);
  const context = contextOf(command);
  const record = await deps.turns.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record !== undefined) {
    await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Queued, outcome, context);
    return;
  }
  try {
    await ensuredThread(deps, row);
    const queued = await queuedTurnOf(deps, { ...row, input: await inputOf(deps, row) });
    const { turn, isNew } = await deps.turns.appendIfRunAbsent({ ...queued, ...outcome }, context);
    if (!isNew)
      await deps.turns.completeIfStatus(turn.id, ExecutionRecordStatus.Queued, outcome, context);
  } catch (error) {
    if (!isEndWithoutRecord(error)) throw error;
  }
}

/** A queued record whose row is claimed by a worker: the request written on its tree for the worker to read; `true` while it is not over. */
async function requested(
  parts: QueuedInterruptParts,
  record: Turn & { readonly runId: string },
  command: CancelCommand,
): Promise<boolean> {
  const { deps } = parts;
  const tree = { tenantId: record.tenantId, rootExecutionId: record.runId };
  await writeCancelRequest(parts, tree, {
    requestedAt: parts.clock.now().toISOString(),
    ownerId: command.ownerId ?? null,
    reason: command.reason,
    threadId: record.threadId,
    kind: command.kind,
    mode: command.mode,
  });
  const now = (await deps.turns.byIds([record.id]))[0];
  if (now !== undefined && ["queued", "running", "paused"].includes(now.status)) return true;
  // it ended between the request and now: the request goes with the tree's keys
  await parts.trees.deleteAllInTree(tree);
  return false;
}

/** The record of a root with no row left to claim, ended when it still says `queued`; `true` when this call ended it. */
async function endedLeftover(
  deps: AppDeps,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  command: CancelCommand,
): Promise<boolean> {
  const record = await deps.turns.findByTenantIdAndRunId(tree.tenantId, tree.rootExecutionId);
  if (record?.status !== QUEUED) return false;
  return deps.turns.completeIfStatus(
    record.id,
    ExecutionRecordStatus.Queued,
    endedOutcomeOf(command),
    contextOf(command),
  );
}

/**
 * One root whose row waits in the queue, withdrawn and its record ended cancelled (an erasure's phase 1, #1614): nothing ran, so
 * nothing is undone and no worker is needed. `false` when a worker claimed it first (the mark the caller wrote is what the worker
 * ends it by) or the root is over. A record still `queued` whose row is gone or ended — another withdrew the row and died before
 * the record (#1609) — is ended here: no sweep looks at it, and an erasure would wait for it for ever.
 */
export async function withdrawnRoot(
  parts: QueuedInterruptParts,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  command: CancelCommand,
): Promise<boolean> {
  const row = await parts.rootQueue.findByTenantIdAndExecutionId(
    tree.tenantId,
    tree.rootExecutionId,
  );
  if (row?.status === ExecutionRecordStatus.Running) return false;
  if (row?.status !== ExecutionRecordStatus.Queued) return endedLeftover(parts.deps, tree, command);
  if (!(await parts.rootQueue.withdrawQueuedByExecutionId(tree.tenantId, tree.rootExecutionId)))
    return false;
  await endedRecord(parts.deps, row, command);
  return true;
}

/** A row that reads `Queued` again, withdrawn — atomically against a claim; `false` when it is not queued or a claim won. */
const withdrawnAgain = async (
  rootQueue: RootExecutionQueueRepository,
  row: QueuedRootExecution,
): Promise<boolean> =>
  row.status === ExecutionRecordStatus.Queued &&
  (await rootQueue.withdrawQueuedByExecutionId(row.tenantId, row.executionId));

/** What became of one `queued` record the thread's withdrawal did not reach. */
type Settled = "ended" | "asked" | "none";

/**
 * One `queued` record the thread's withdrawal did not reach: its row withdrawn now when it reads `Queued` again (claimed during
 * the withdrawal and put back since — a worker that could not take it), else the request for a row claimed, else the record
 * of a row ended or erased ended here.
 */
async function settledRecord(
  parts: QueuedInterruptParts,
  record: Turn & { readonly runId: string },
  command: CancelCommand,
): Promise<Settled> {
  const { deps, rootQueue } = parts;
  const row = await rootQueue.findByTenantIdAndExecutionId(record.tenantId, record.runId);
  if (row !== undefined && (await withdrawnAgain(rootQueue, row))) {
    await endedRecord(deps, row, command);
    return "ended";
  }
  // claimed — again, when the withdrawal just now lost to a claim: the worker reads the request after whichever claim takes it
  if (row?.status === ExecutionRecordStatus.Running || row?.status === ExecutionRecordStatus.Queued)
    return (await requested(parts, record, command)) ? "asked" : "none";
  const tree = { tenantId: record.tenantId, rootExecutionId: record.runId };
  return (await endedLeftover(deps, tree, command)) ? "ended" : "none";
}

/**
 * The thread's queued roots, cancelled or stopped (`command.kind`): rows withdrawn and their records ended; a record still
 * `queued` whose row a worker claimed gets the request; a `queued` record with no row left (a row ended or erased under it)
 * is ended here, so no record waits for ever.
 */
export async function interruptedQueued(
  parts: QueuedInterruptParts,
  thread: ThreadKey,
  command: CancelCommand,
): Promise<QueuedSettlement> {
  const { deps, rootQueue } = parts;
  const rows = await rootQueue.withdrawQueuedByThread(thread.tenantId, thread.threadId);
  for (const row of rows) await endedRecord(deps, row, command);
  const withdrawn = new Set(rows.map((row) => row.executionId));
  const waiting = (await deps.turns.lastTurns(thread.tenantId, thread.threadId, RECORDS)).filter(
    (record): record is Turn & { readonly runId: string } =>
      record.status === QUEUED &&
      record.workflow === deps.config.name &&
      record.runId !== null &&
      !withdrawn.has(record.runId),
  );
  let askedOf = 0;
  let endedHere = rows.length;
  for (const record of waiting) {
    const settled = await settledRecord(parts, record, command);
    if (settled === "ended") endedHere += 1;
    if (settled === "asked") askedOf += 1;
  }
  return { withdrawn: endedHere, requested: askedOf };
}
