import { treeLostError, writtenEnd } from "../run/ended-record.js";
import { inTenant } from "../flow/context/tenant-scope.js";
import { isExecutionCancelled } from "../core/execution-cancelled.js";
import type { FrameLease } from "../flow/context/frame.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { runningOutcome } from "../run/execute.js";
import { executionVersions } from "../run/versions.js";
import { usd } from "../units/index.js";
import { RecordEnd, type Turn } from "../turns/index.js";
import { STOPPED_STOP_REASON } from "./interrupt-requests.js";
import type { AppDeps } from "./app-deps.js";
import { endedOutcomeOf, endOfOver } from "./ended-outcome.js";
import { assertUndoReadable, undoBlockedError } from "./ended-tree-readable.js";
export { assertUndoReadable, undoBlockedError };
import { isStop, reasonOfError } from "./interrupt-requests.js";
import { executionEventAt } from "./run-events.js";
import { forgetTree, treeOf } from "./tree-ends.js";
import { historyEndOf, keepExecutionRecord } from "./execution-history.js";
import { isCheckpointUnreadable } from "./checkpoint-readable.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import { withKnownContexts } from "./tree-origin.js";
import { undoneTreeEnd, type EndedTreeUndo } from "./tree-unwind.js";
import { undoHeld } from "./held-undo.js";
import { readableParts, undoTakeoverOf, type EndLease } from "./undo-takeover.js";
import { partsOfEnded } from "./unread-tree.js";
import { isUnwinding } from "../flow/runtime/compensation/unwinding-marks.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { leaseScope } from "./lease-scope.js";
import { lostRunUsageOf, tallyLostRun } from "./lost-attempt.js";
import { cancelledOutputOf } from "./cancelled-output.js";
import { ExecutionStatus } from "./types.js";
import type { CancelledExecutionOutput, StoppedExecutionOutput } from "./types.js";

/**
 * Ending a tree without a pass, under its lease (#360's cancel request, `app.cancel` of a paused
 * tree, #340 PR 4's interrupted undo): its undo is marked under way and its record is `running`
 * while it runs (#340 S7 3: a crash mid-undo is found by the recovery sweep), its paused run dropped
 * (its pauses withdrawn, #337), its open undoable actions undone, then its record ended — cancelled,
 * or failed with `ExecutionError.CompensationFailed` when an undo failed —, its keys and pauses forgotten and
 * `onExecutionCancel` (`onExecutionError` for a failure) observed once, only when this call ended
 * the record. A cancel is an outcome, not an error: it is reported as a cancelled output (#1341).
 */

/** What ending a tree without a pass needs from its workflow's app. */
export type EndedTreeParts = Pick<
  TreeMoveParts,
  "deps" | "paused" | "trees" | "clock" | "leases" | "isLook"
>;

/**
 * The root's record, by its id (#808: however many later turns its thread has); `undefined` when it
 * has none on its thread.
 */
export async function rootRecordOf(deps: AppDeps, state: TreeState): Promise<Turn | undefined> {
  const record = await deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  return record?.threadId === state.threadId ? record : undefined;
}

/**
 * Ends the record under the root's lease; `true` when this call did (it is the one). A holder that lost the tree is refused
 * (#1850) and hands over: whoever holds the tree goes on with it, so nothing of it is forgotten here. One that ended meanwhile
 * under this lease is only cleaned up.
 */
async function endedRecord(
  deps: AppDeps,
  { runId }: TreeState,
  { id: turnId, route, costUsd }: Turn,
  { error, lease }: { readonly error: Error; readonly lease: FrameLease },
): Promise<boolean> {
  // the operator's reason goes to the thread's status history with the record's end (#1341d)
  const context = { reason: reasonOfError(error) };
  const ending = { turns: deps.turns, lease };
  const outcome = endedOutcomeOf({ route, costUsd }, error);
  const end = await writtenEnd(ending, { runId, turnId }, outcome, context);
  if (end === RecordEnd.LeaseLost) throw treeLostError(runId);
  return end === RecordEnd.Written;
}

/** How a tree ended without a pass: its final error, and whether this call ended its record. */
export interface EndedTree {
  readonly error: Error;
  readonly isEnded: boolean;
  /** The cancelled or stopped output, when the tree's final error is that (not an undo that failed). */
  readonly output?: CancelledExecutionOutput | StoppedExecutionOutput;
}

/** Why and under what the tree ends: its cause, and the signal its undo stops on. */
export interface TreeEnd {
  readonly cause: Error;
  readonly signal: AbortSignal;
  /** The lease the undo runs under: its actions fence with it (#471). */
  readonly lease: EndLease;
  /** Where what the undo ran goes, for a caller that keeps the record again (#635). */
  readonly undo?: EndedTreeUndo;
  /** True only for a brand-new `first` pass whose Turn record was never written yet (#807 AC2). */
  readonly isFirstPass?: boolean;
  /** Defers dropping the paused run to `forgetTree` after `endRecordOf` when ending a drain pass before it starts (`s18d`). */
  readonly deferDropPause?: boolean;
}

/** Ends the tree as described above. */
export const endedWithoutPass = (
  parts: EndedTreeParts,
  state: TreeState,
  end: TreeEnd,
): Promise<EndedTree> =>
  inTenant(state.tenantId, async () =>
    // before the tree's checkpoint goes: its end's event is told after it
    endedOutsidePass(parts, await withKnownContexts(parts.deps, state), end),
  );

async function endedOutsidePass(
  parts: EndedTreeParts,
  state: TreeState,
  end: TreeEnd,
): Promise<EndedTree> {
  const undo: EndedTreeUndo = end.undo ?? {};
  // up to and including the failed record, the lease is held (#928): an unanswered call there hands
  // over; the cleanup after it (kept record, keys, observers) stays outside
  const { deps, lost, ended, isEnded } = await leaseScope(end.lease, () =>
    endedUnderLease(parts, state, { ...end, undo }),
  );
  const error: Error = ended;
  // its undo ran here without a pass: the record lists what ran, as the event does (#484); kept
  // before the tree is forgotten (#699): a pod killed in the cleanup's round trips keeps it
  const { compensations } = undo;
  if (isEnded) await keepExecutionRecord(deps, state, historyEndOf(error, compensations, lost));
  if (isEnded) tallyLostRun(deps, state, lost);
  // read before the tree's keys go: what it spent and undid, as the caller and the event report it
  const output = isExecutionCancelled(error)
    ? await cancelledOutputOf(deps, state, { cause: error, compensations, lostUsage: lost })
    : undefined;
  await forgetTree(parts, state, error);
  // an ended tree is no longer held (#1458): `app.stop` and a cancel end a held tree, the hold goes with it
  await parts.leases.clearFrameworkHold(treeOf(state));
  if (isEnded) {
    const event = executionEventAt(state, deps);
    if (output === undefined)
      await deps.observer.onExecutionError({ ...event, error, compensations: compensations ?? [] });
    else if (output.status === ExecutionStatus.Stopped)
      await deps.observer.onExecutionStop({ ...event, reason: output.reason, spend: output.spend });
    else
      await deps.observer.onExecutionCancel({
        ...event,
        compensations: output.compensations,
        spend: output.spend,
        reason: output.reason,
      });
  }
  return output === undefined ? { error, isEnded } : { error, isEnded, output };
}

/**
 * The tree's undo marked under way; whether `cause` is a stop that cuts off one that was already (#1763: it was held
 * there), so that the tree's record says what is left undone.
 */
async function markedUnwinding(
  parts: EndedTreeParts,
  state: TreeState,
  cause: Error,
): Promise<boolean> {
  const { markTreeUnwinding } = await lazyLoad(import("./compensation/root-unwind.js"));
  const isCut = isStop(cause) && (await isUnwinding(parts.trees, treeOf(state)));
  await markTreeUnwinding(parts.deps, state, cause);
  return isCut;
}

/** What the tree ends with once undone; an undo that met a hold holds the tree and rejects (`undoHeld`). */
async function undoneOrHeld(
  parts: EndedTreeParts,
  state: TreeState,
  end: TreeEnd & { readonly undo: EndedTreeUndo },
): Promise<Error> {
  const { cause: error, signal, lease } = end;
  const takeover = undoTakeoverOf(parts, state, lease);
  const failure = { error, signal, lease, isLook: parts.isLook, takeover };
  try {
    return await undoneTreeEnd(parts.deps, state, failure, end.undo);
  } catch (thrown) {
    return undoHeld(parts, state, end.lease, thrown);
  }
}

/** Drops the pause the tree rested at, when its thread still shows it. */
async function droppedPause(
  paused: EndedTreeParts["paused"],
  state: TreeState,
  cause: TreeEnd["cause"],
): Promise<void> {
  const stored = await paused.find(state);
  if (stored?.run.runId === state.runId) await paused.drop(state, state.runId, cause);
}

/** Puts what a stop left of an undo under way (#1763) into the end's records. */
async function tellLeftUndone(deps: AppDeps, state: TreeState, undo: EndedTreeUndo): Promise<void> {
  const { leftUndone } = await lazyLoad(import("./compensation/left-undone.js"));
  undo.compensations = await leftUndone(deps, state);
}

/**
 * The part of the end that runs under the lease: the undo and the record's failure. Every end without a pass comes through
 * here (a cancel, a stop, the sweeps, an undo taken over), so this is where a tree that is over already is left as it ended
 * (#1152): its undo ran before its record ended, and the marks that say so may be gone while its checkpoint is still there.
 */
async function endRecordOf(
  deps: AppDeps,
  state: TreeState,
  record: Turn | undefined,
  ended: Error,
  lease: EndLease,
  isFirstPass?: boolean,
): Promise<boolean> {
  if (record !== undefined) return endedRecord(deps, state, record, { error: ended, lease });
  if (isFirstPass !== true || !isExecutionCancelled(ended)) return false;
  const outcome = runningOutcome([], usd(0));
  const stopReason = isStop(ended) ? STOPPED_STOP_REASON : ended.message;
  const status = isStop(ended) ? ("stopped" as const) : ("cancelled" as const);
  const { runId, threadId, tenantId } = state;
  const base = { runId, threadId, tenantId, workflow: deps.config.name, task: "", replayOf: null };
  const recordEnd = { ...base, ...executionVersions(deps), ...outcome, status, stopReason };
  const { isNew } = await deps.turns.appendIfRunAbsent(recordEnd);
  return isNew;
}

async function endedUnderLease(
  given: EndedTreeParts,
  state: TreeState,
  end: TreeEnd & { readonly undo: EndedTreeUndo },
) {
  const record = await rootRecordOf(given.deps, state);
  const over = endOfOver(record, end.cause);
  if (over !== undefined) {
    const { deps } = await partsOfEnded(given, treeOf(state));
    return { deps, lost: [], ended: over, isEnded: false };
  }
  const parts = await readableParts(given, state, end.lease, end.cause);
  const { deps, paused } = parts;
  // a checkpoint no key opens (#1401, #1458): a cancel cannot undo it and fails closed before any write — the
  // checkpoint and the hold stay, nothing is forgotten; a stop undoes nothing and goes on (a header-only record)
  const isUnreadable = await isCheckpointUnreadable(deps, state);
  if (isUnreadable && !isStop(end.cause)) throw undoBlockedError(state);
  // a run no recovery continues lost its pass (#860 D1): read before its tree's keys go
  const lost = await lostRunUsageOf(parts, state);
  const isUndoCut = !isUnreadable && (await markedUnwinding(parts, state, end.cause));
  if (record !== undefined) {
    const running = runningOutcome(record.route, record.costUsd);
    await deps.turns.completeIfStatus(record.id, ExecutionRecordStatus.Paused, running);
  }
  if (end.deferDropPause !== true) await droppedPause(paused, state, end.cause);
  const ended = await undoneOrHeld(parts, state, end);
  if (isUndoCut && end.undo.isHeldStopMissing !== true) await tellLeftUndone(deps, state, end.undo);
  const isEnded = await endRecordOf(deps, state, record, ended, end.lease, end.isFirstPass);
  return { deps, lost, ended, isEnded };
}
