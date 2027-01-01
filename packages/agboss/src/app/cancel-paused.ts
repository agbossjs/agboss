import { ExecutionError } from "../core/error-families/run-errors.js";
import { InterruptKind, interruptErrorOf } from "./interrupt-requests.js";
import type { InterruptMode } from "./interrupt-types.js";
import { writeCancelRequest, type CancelParts } from "./cancel-requests.js";
import {
  assertUndoReadable,
  endedWithoutPass,
  rootRecordOf,
  undoBlockedError,
} from "./ended-tree.js";
import { unsealErrorOf } from "./hold-reason.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { CancelBound } from "./cancel-bound.js";
import type { ThreadKey } from "./live-runs.js";
import type { PausedExecution } from "./paused-runs.js";
import { treeOf } from "./tree-ends.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { rootTakeOf } from "./execution-leases.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { TreeState } from "./tree-move-types.js";
import type { CancelRequestOptions } from "../infrastructure/execution-lease-contract.js";

/** Who asked for the cancel or stop, why, and (a stop's) how: `app.cancel` / `app.stop` options. */
export interface CancelCommand {
  readonly ownerId?: string | undefined;
  readonly reason?: string | undefined;
  /** `Stop` (#1341b): the tree is stopped, nothing undone; absent: cancelled. */
  readonly kind?: InterruptKind | undefined;
  readonly mode?: InterruptMode | undefined;
  /** A cancel of a held tree (#1552, internal): bound to its hold, refused once the tree is lifted or held again. */
  readonly heldBy?: HeldCancelBinding | undefined;
  /** How long the caller waits for the ends this cancel carries out (#1850, internal); absent: until they are done. */
  readonly bound?: CancelBound | undefined;
}

/** The hold a cancel of a held tree is bound to (#1552): `app.cancelHeld` and the hold policy's `ttl` pass it. */
export interface HeldCancelBinding {
  readonly rootExecutionId: string;
  readonly holdEpoch: number;
}

/** What the store's mark is bound by, for a command bound to a hold. */
export const boundOf = (
  command: Pick<CancelCommand, "heldBy"> | undefined,
): CancelRequestOptions | undefined =>
  command?.heldBy === undefined ? undefined : { expectedHoldEpoch: command.heldBy.holdEpoch };

/** The status of a cancelled root (text: a record's status may be compared with it). */
const CANCELLED: string = ExecutionRecordStatus.Cancelled;
const STOPPED: string = ExecutionRecordStatus.Stopped;

/**
 * The thread's paused run or, when an execution is named, that one's, though the thread's row is another's (#1889). Without a
 * row it is read from the tree's checkpoints: one no key opens, the root's or a child's (#1925), refuses the cancel as below.
 */
async function pausedRunOf(
  { deps, paused }: Pick<CancelParts, "deps" | "paused">,
  thread: ThreadKey,
  runId: string | undefined,
  command: CancelCommand | undefined,
): Promise<PausedExecution | undefined> {
  if (runId === undefined) return paused.find(thread);
  const state = { ...thread, runId, startedVersion: deps.config.version };
  try {
    return await paused.find(thread, { runId });
  } catch (error) {
    if (command?.kind === InterruptKind.Stop || unsealErrorOf(error) === undefined) throw error;
    throw undoBlockedError(state);
  }
}

/**
 * `app.cancel` or `app.stop` of a thread whose tree rests paused on this application (#340 PR 3, Q6): under
 * the tree's lease its record is set `running` (S7 3) and its paused run dropped — its pauses withdrawn (#337) —;
 * a cancel then undoes its open undoable actions (each bounded by `compensationTimeout`), a stop undoes
 * nothing (#1341b); then its record is ended, its keys removed and `onExecutionCancel` / `onExecutionStop`
 * observed (#1341). The call returns after that, or at its `bound` (#1850) while the end goes on; `false` when
 * the thread rests paused no more. An undo that failed — the others ran — ends the tree with
 * `ExecutionError.CompensationFailed` (`onExecutionError`), its cause the `ExecutionCancelledError` (S7 1),
 * and rejects the cancel with it unless the cancel had answered by then. With `runId`, only that execution's
 * paused run (#807).
 */
export async function cancelledPaused(
  parts: CancelParts,
  thread: ThreadKey,
  runId?: string,
  command?: CancelCommand,
): Promise<boolean> {
  const { deps } = parts;
  const found = await pausedRunOf(parts, thread, runId, command);
  if (found === undefined) return false;
  // a cancel of one execution (#807) holds that tree's lease and ends that run only — never
  // another run of its thread, paused before the look or since
  const tree = { ...thread, runId: runId ?? found.run.runId };
  // Stryker disable next-line LogicalOperator: only the ids of this state are read before the end below, which reads the version of the run it finds again
  const startedVersion = found.run.startedVersion ?? deps.config.version;
  // the mark first (#909): from here on no effect of the tree but its undo's is accepted; and the
  // tree key (#1073), the one request an expiry's holder or a lease taken over reads
  const requested = { tenantId: thread.tenantId, rootExecutionId: tree.runId };
  // a cancel of a tree whose checkpoint no key opens (#1401, #1458) fails closed before its mark is written
  await assertUndoReadable(parts, { ...tree, startedVersion }, command);
  // #1552: a cancel bound to a hold the tree no longer has changes nothing
  if (!(await requestedBy(parts, requested, thread, command))) return false;
  const end = () => endedPaused(parts, thread, { ...tree, startedVersion }, command);
  return command?.bound === undefined ? end() : command.bound.within(requested, end, true);
}

/** Ends the paused tree under its lease; `false` when a holder moved it on meanwhile and did not end it as asked. */
async function endedPaused(
  parts: CancelParts,
  thread: ThreadKey,
  tree: TreeState,
  command: CancelCommand | undefined,
): Promise<boolean> {
  const { deps, paused, leases } = parts;
  const take = rootTakeOf(deps.pause, tree, LeaseTakeoverReason.Cancelled);
  const lease = await leases.hold(treeOf(tree), undefined, take);
  try {
    // a holder moved it meanwhile — not paused any more, or another run of the thread paused
    // since: the caller asks its holder instead. The run is read, not dropped: the end below
    // marks the tree unwinding and moves its record off `paused` first, then drops the run and
    // closes its pauses (#1132) — an instance that dies between any two of these leaves a tree
    // the recovery sweep or a second cancel finishes, never a pause open under a run that is gone
    const run = (await paused.find(thread, { runId: tree.runId }))?.run;
    if (run?.runId !== tree.runId) return await endedAsCancelled(parts, tree, treeOf(tree));
    const state = { ...tree, startedVersion: run.startedVersion ?? deps.config.version };
    const cause = pausedCauseOf(command, thread);
    const ended = await endedWithoutPass(parts, state, { cause, signal: lease.signal, lease });
    if (ended.error instanceof ExecutionError.CompensationFailed) throw ended.error;
    // no output: the tree was over before this call had its lease, and by no cancel
    return ended.output !== undefined;
  } finally {
    await lease.release();
  }
}

/** Why a paused tree ends: the cancel or stop of `command` (a cancel when it names no kind). */
const pausedCauseOf = (command: CancelCommand | undefined, thread: ThreadKey) =>
  interruptErrorOf(
    { kind: command?.kind ?? InterruptKind.Cancel, reason: command?.reason },
    thread.threadId,
    " while paused",
  );

/** The cancel's request written for `thread`: its mark and key, and its row of the status history; `false` when refused. */
const requestedBy = (
  parts: CancelParts,
  tree: ExecutionTree,
  thread: ThreadKey,
  command: CancelCommand | undefined,
): Promise<boolean> =>
  writeCancelRequest(
    parts,
    tree,
    {
      requestedAt: parts.clock.now().toISOString(),
      ownerId: command?.ownerId ?? null,
      threadId: thread.threadId,
      reason: command?.reason,
      ...(command?.kind === undefined ? {} : { kind: command.kind, mode: command.mode }),
    },
    boundOf(command),
  );

/**
 * A holder moved the tree while this cancel waited for its lease (#1073): when it ended the tree
 * as cancelled — it read this request — the cancel did its job; when the tree ended otherwise the
 * request is withdrawn (it goes with the tree's keys) and the cancel was too late.
 */
async function endedAsCancelled(
  parts: CancelParts,
  state: TreeState,
  tree: ExecutionTree,
): Promise<boolean> {
  const record = await rootRecordOf(parts.deps, state);
  if (record === undefined || record.status === "running" || record.status === "paused")
    return false;
  await parts.trees.deleteAllInTree(tree);
  return CANCELLED === record.status || STOPPED === record.status;
}
