import type { ExecutionContextValues } from "../flow/context/context-values.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { startNamed, validStartInput } from "../flow/runtime/start-input.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";
import { queuedTurnFrom, type QueuedTurn } from "../run/queued-turn.js";
import { isThreadRefusal } from "../run/thread.js";
import type { Turn } from "../turns/index.js";
import type { AppDeps } from "./app-deps.js";
import { knownRootBar } from "./parked-roots.js";
import { ensuredThread, queuedTurnOf } from "./queued-record.js";
import { FAILED, failedUnstartable, type QueuedRootEnd } from "./queued-root-end.js";
import { openedPayloadOf, TREE_OVER } from "./queued-unreadable.js";
import { releasedKeyOf } from "./refused-root.js";
import type { QueuedRootParts } from "./run-queued-root.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import type { TreeState } from "./tree-move-types.js";
import { isHeldUnbegun, isHeldUnread, restedHeld, type TakeOfRoot } from "./unbegun-takeover.js";

/**
 * What a claimed root needs before its first pass (#1614). Its payload is opened under the lease of its tree (#1895): opening it runs code
 * of the application (a codec, the validation of the input), and a process that dies there leaves a lease the next worker takes over, so it
 * is counted like every other takeover. What says that the payload is not to be opened at all is looked at first. Nothing is written for a row
 * before its payload is opened, unless a worker died with it: the seal says whether the row is what the ingress queued.
 */

/** A claimed row that can be run: the run to make. */
export interface PreparedRoot {
  readonly state: TreeState;
  readonly contexts: ExecutionContextValues;
  readonly input: unknown;
  readonly turn: QueuedTurn;
}

/** What preparing a row came to, when it is no run to make. */
type Unprepared =
  /** The row's end; `undefined`: the root is another worker's, or the recovery's, and so is its row. */
  | { readonly end: QueuedRootEnd | undefined }
  /** The framework holds its tree: the row stays claimed. */
  | { readonly isHeld: true }
  /** A cancel or a stop was recorded, and a worker died with the root before: it is ended with its payload closed. */
  | { readonly marked: Turn };

/** The tree of a row, as far as it is known with the payload closed. */
export const rowStateOf = (deps: AppDeps, row: QueuedRootExecution): TreeState => ({
  runId: row.executionId,
  threadId: row.threadId,
  tenantId: row.tenantId,
  startedVersion: deps.config.version,
});

/** The end of a row whose thread or record the store refuses for good; any other error is rethrown. */
async function refusedEnd(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
  error: unknown,
): Promise<QueuedRootEnd> {
  // its tree is over for good (#1689): erased, or ended and collected. No worker can run the row, so it ends, and its business
  // key stays used: the root may have run before, and a repeat under the key must not run it again
  if (error instanceof ExecutionError.Erased) return TREE_OVER;
  // another owner's thread, or another workflow's, is never adopted (two roots raced one id): the root is refused
  if (!isThreadRefusal(error)) throw error;
  // it can never run: its business key is given back (#1609), as the ingress that queued it would have
  if (row.idempotencyKeyDigest !== undefined)
    await releasedKeyOf({ ...parts.cancel, cancel: parts.cancel }, row);
  return FAILED;
}

/**
 * The end of a row whose lease cannot be taken: `undefined` while another holds it. The lease of a tree that is over for good is refused
 * for ever (#1689), and only the thread's write says so: without it every worker would claim the row and put it back.
 */
export async function endOfUntaken(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
): Promise<QueuedRootEnd | undefined> {
  try {
    await ensuredThread(parts.deps, row);
    return undefined;
  } catch (error) {
    if (error instanceof ExecutionError.Erased) return TREE_OVER;
    // whether the row is refused is for the worker that gets the lease to say
    if (isThreadRefusal(error)) return undefined;
    throw error;
  }
}

/** The `queued` record of a row whose payload stays closed: the one that is there, or one with an empty task line. */
const unopenedRecord = async (deps: AppDeps, row: QueuedRootExecution): Promise<Turn> =>
  (await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, { ...row, input: {} }))).turn;

/**
 * Why the payload is not to be opened: a mark that cannot be read, one that a dead worker left to end, too many takeovers (#1878). The last
 * two leave a record, and so need the thread.
 */
async function leftClosed(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
  lease: TakeOfRoot,
): Promise<Unprepared | undefined> {
  const state = rowStateOf(parts.deps, row);
  // a paused root is counted too (#1878); it is parked once its record is there (#1890, `runUnderLease`)
  const bar = await knownRootBar(parts.cancel.leases, row);
  if (bar === undefined) return { end: { kind: "unstarted" } };
  const hasLostWorker = lease.taken?.previousToken !== undefined;
  if (hasLostWorker) await ensuredThread(parts.deps, row);
  if (bar === "ending")
    return hasLostWorker ? { marked: await unopenedRecord(parts.deps, row) } : undefined;
  const isStopped = await isHeldUnread(parts.cancel, state, lease);
  if (!isStopped && !(await isHeldUnbegun(parts.cancel, state, lease))) return undefined;
  // `listHeld` reads the record, and with none the look at stuck rows would put the row back at every sweep
  await unopenedRecord(parts.deps, row);
  await restedHeld(parts.cancel, state);
  return { isHeld: true };
}

/** The payload opened, the input valid, then the thread (never another owner's) and the `queued` record in place. */
async function openedRoot(
  { deps }: QueuedRootParts,
  row: QueuedRootExecution,
  lease: HeldExecutionLease,
): Promise<PreparedRoot | Unprepared> {
  const opened = await openedPayloadOf(deps, row);
  if (opened === undefined) return { end: { kind: "unreadable" } };
  if (opened instanceof Error)
    return { end: await failedUnstartable(deps, rowStateOf(deps, row), opened, lease) };
  const { contexts } = opened;
  const state = { ...rowStateOf(deps, row), origin: contexts.mesh?.trusted?.origin, contexts };
  let input: unknown;
  try {
    input = validStartInput(startNamed(deps.graph, row.start), opened.input);
  } catch (error) {
    // a payload that is no input of its start: nothing can run it
    return { end: await failedUnstartable(deps, state, error, lease) };
  }
  await ensuredThread(deps, row);
  const { turn } = await deps.turns.appendIfRunAbsent(await queuedTurnOf(deps, { ...row, input }));
  return { state, contexts, input, turn: queuedTurnFrom(turn) };
}

/** What a claimed row comes to under the lease of its tree: its run, prepared, or why there is none to make. */
export async function preparedRoot(
  parts: QueuedRootParts,
  row: QueuedRootExecution,
  lease: HeldExecutionLease,
): Promise<PreparedRoot | Unprepared> {
  try {
    return (await leftClosed(parts, row, lease)) ?? (await openedRoot(parts, row, lease));
  } catch (error) {
    return { end: await refusedEnd(parts, row, error) };
  }
}
