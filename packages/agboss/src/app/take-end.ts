import { orReleased, releasedWith } from "./lease-guard.js";
import { isUnwinding, UNWINDING_KEY } from "../flow/runtime/compensation/unwinding-marks.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import type { HeldExecutionLease } from "./execution-leases.js";
import { frozenOutputOf, type FreezeMarks } from "./external-pause.js";
import { isHandedOver } from "./handed-over.js";
import { holdReasonOf } from "./hold-reason.js";
import { heldUndoOutputOf, isUndoHeld, undoHeld } from "./held-undo.js";
import { CANCEL_REQUEST_KEY } from "./interrupt-requests.js";
import { ExecutionLeaseLostError } from "./lease-lost.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { ExecutionOutput } from "./types.js";

/**
 * What ends a tree at a lease take, the one place a resume, a recovery and an expiry all pass: a
 * cancel or stop request (#360, #1341b) ends it as cancelled or stopped; an undo under way (#340
 * PR 4) is finished; a tree paused from outside (#1341c) rests with its output — the answer that
 * brought the take stays recorded and the sweep's wake takes it after the unpause. The lease is
 * released when the tree ended or a read here fails (#1609); `undefined` otherwise, the take goes on.
 */

/** Options of `endedAtTakeOf`: callers pass `true` when unpausing, or flags for a pre-pass check. */
export interface TakeEndOptions {
  /** The take of `app.unpause`: the tree frozen from outside is the very thing being lifted. */
  readonly isUnpausing?: boolean | undefined;
  /** Pre-pass check inside `drain-passes.ts`: parallel strict reads, hand-over on read errors, and full pause/hold metadata. */
  readonly isBeforePass?: boolean | undefined;
  /** A brand-new `first` pass whose Turn record does not exist yet. */
  readonly isFirstPass?: boolean | undefined;
  /** Writes the unstarted first pass's Turn record and initial checkpoint before parking. */
  readonly parkFirst?: ((lease: HeldExecutionLease) => Promise<void>) | undefined;
}

const ALIVE: readonly string[] = [ExecutionRecordStatus.Running, ExecutionRecordStatus.Paused];

/** Wraps a pre-pass read error as a hand-over unless it is already a hand-over, a held undo, or a hold. */
export const asHandOverOf = (state: TreeState, error: unknown): unknown =>
  isHandedOver(error) || isUndoHeld(error) || holdReasonOf(error) !== undefined
    ? error
    : new ExecutionLeaseLostError({ rootExecutionId: state.runId, cause: error });

export async function endedAtTakeOf(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  /** The take of `app.unpause` (`true`), or options of a pre-pass check. */
  given: boolean | TakeEndOptions = false,
): Promise<ExecutionOutput | Error | undefined> {
  const options: TakeEndOptions = typeof given === "boolean" ? { isUnpausing: given } : given;
  try {
    return options.isBeforePass === true
      ? await prePassEndedOf(parts, state, lease, options)
      : await endedOrFrozen(parts, state, lease, options);
  } catch (error) {
    // #1763: its undo cannot go on — the tree is held, and that is what the taking call resolves with
    return heldUndoOutputOf(parts, state, error);
  }
}

type PrePassReads = readonly [
  unknown,
  unknown,
  {
    readonly isCancelRequested: boolean;
    readonly stop?: unknown;
    readonly undos?: readonly unknown[];
  },
  FreezeMarks,
];

const readPrePass = (parts: TreeMoveParts, state: TreeState): Promise<PrePassReads> => {
  const tree = treeOf(state);
  // `WITHOUT_RECOVERY_KEY` is for takeovers only (written before the holder's own first pass, #860).
  return Promise.all([
    parts.trees.findByIdInTree(tree, CANCEL_REQUEST_KEY),
    parts.trees.findByIdInTree(tree, UNWINDING_KEY),
    parts.leases.markedOf(tree),
    parts.leases.pauseOf(tree),
  ]);
};

async function isAliveMarked(
  parts: TreeMoveParts,
  state: TreeState,
  isFirstPass: boolean,
): Promise<boolean> {
  const record = await parts.deps.turns.findByTenantIdAndRunId(state.tenantId, state.runId);
  return record === undefined
    ? isFirstPass
    : record.threadId === state.threadId && ALIVE.includes(record.status);
}

async function endIfMarked(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  // Stryker disable next-line BooleanLiteral: every caller of unexported endIfMarked passes isFirstPass explicitly
  isFirstPass = false,
): Promise<ExecutionOutput | Error> {
  const { endCancelled } = await lazyLoad(import("./cancel-requests.js"));
  try {
    return await endCancelled(parts, state, lease, undefined, isFirstPass, true);
  } finally {
    await lease.release();
  }
}

const hasStopOrCancel = (found: PrePassReads): boolean => found[0] !== undefined;

const hasRowMark = (found: PrePassReads): boolean =>
  found[2].isCancelRequested || found[2].stop !== undefined;

/**
 * Parallel strict pre-pass check (4 independent reads in 1 wave; 0 duplicate reads on Stop/Pause):
 * any store error on these reads releases the lease and hands over as `ExecutionLeaseLostError`,
 * leaving checkpoints, keys, answers, children and the Turn intact for recovery.
 */
async function prePassFrozenOrParts(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  options: TakeEndOptions,
  found: PrePassReads,
): Promise<ExecutionOutput | Error | undefined> {
  const [, , rowMarks, marks] = found;
  if (marks.pause === undefined && marks.hold === undefined) {
    return (rowMarks.undos?.length ?? 0) > 0 ? begunPartsEnded(parts, state, lease) : undefined;
  }
  try {
    return await frozenOutputOf(parts, state, lease, { ...options, prefetchedMarks: marks });
  } catch (error) {
    throw asHandOverOf(state, error);
  }
}

async function prePassEndedOf(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  options: TakeEndOptions,
): Promise<ExecutionOutput | Error | undefined> {
  let found: PrePassReads;
  try {
    found = await readPrePass(parts, state);
  } catch (error) {
    return releasedWith(lease, asHandOverOf(state, error));
  }
  const [, unwinding] = found;
  const isFirst = options.isFirstPass === true;
  if (hasStopOrCancel(found)) return endIfMarked(parts, state, lease, isFirst);
  if (hasRowMark(found)) {
    const alive = await isAliveMarked(parts, state, isFirst).catch((error: unknown) =>
      releasedWith(lease, asHandOverOf(state, error)),
    );
    if (alive) return endIfMarked(parts, state, lease, isFirst);
  }
  if (unwinding !== undefined) {
    try {
      const { endedUnwindingAtTake } = await lazyLoad(import("./unwinding-takeover.js"));
      return await endedUnwindingAtTake(parts, state, lease);
    } catch (error) {
      throw asHandOverOf(state, error);
    }
  }
  return prePassFrozenOrParts(parts, state, lease, options, found);
}

async function endedOrFrozen(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
  options: TakeEndOptions,
): Promise<ExecutionOutput | Error | undefined> {
  const { endedAtTake } = await lazyLoad(import("./cancel-requests.js"));
  const cancelled = await endedAtTake(parts, state, lease, options.isFirstPass === true);
  if (cancelled !== undefined) return cancelled;
  if (await orReleased(lease, () => isUnwinding(parts.trees, treeOf(state)))) {
    const { endedUnwindingAtTake } = await lazyLoad(import("./unwinding-takeover.js"));
    return await endedUnwindingAtTake(parts, state, lease);
  }
  const frozen =
    options.isUnpausing === true ? undefined : await frozenOutputOf(parts, state, lease, options);
  if (frozen !== undefined) return frozen;
  return begunPartsEnded(parts, state, lease);
}

/** The undos of parts an earlier holder began, ended before any step of the tree runs; a failure ends the tree, a hold holds it. */
async function begunPartsEnded(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput | Error | undefined> {
  const { deps, leases, trees, isLook } = parts;
  const undos = (await lease.undoMarksOf?.(treeOf(state)))?.undos ?? [];
  if (undos.length === 0) return undefined;
  const { partsEndedAtTake } = await lazyLoad(import("./compensation/begun-parts.js"));
  const { readableParts, undoTakeoverOf } = await lazyLoad(import("./undo-takeover.js"));
  let failed;
  try {
    const read = await readableParts(parts, state, lease);
    const takeover = undoTakeoverOf(read, state, lease);
    const call = { cause: undefined, signal: lease.signal, lease, isLook, takeover };
    failed = await partsEndedAtTake(read.deps, state, call);
  } catch (error) {
    try {
      await undoHeld({ deps, leases, trees }, state, lease, error);
    } finally {
      await lease.release();
    }
  }
  if (failed === undefined) return undefined;
  const { endedWithoutPass } = await lazyLoad(import("./ended-tree.js"));
  try {
    const ended = await endedWithoutPass(parts, state, {
      cause: failed.error,
      signal: lease.signal,
      lease,
      alreadyFailed: { keys: failed.keys, records: failed.records },
    });
    return ended.output ?? ended.error;
  } finally {
    await lease.release();
  }
}
