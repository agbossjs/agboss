import { ExecutionError } from "../core/error-families/run-errors.js";
import type { FrameLease } from "../flow/context/frame.js";
import type { CompensationEntry, CompensationRecord } from "../flow/compensation.js";
import type { SharedCleanupBound } from "../flow/runtime/interrupt-wait.js";
import type { AppDeps } from "./app-deps.js";
import type { TreeState } from "./tree-move-types.js";
import { isCancelEnd } from "./cancel-cut.js";
import { keptForNext } from "./kept-for-next.js";
import { heldStopStatusOf } from "./held-stop-check.js";
import { isStop, withReasonAsked } from "./interrupt-requests.js";
import { treeOf } from "./tree-ends.js";
import { lazyLoad } from "../infrastructure/clock.js";
import { pausedErrorOf } from "./paused-tree.js";
import { deferredPause } from "./deferred-end.js";
import type { UndoTakeover } from "./undo-takeover.js";

/**
 * The automatic undo of a tree whose execution ends without a finish (#340 PR 3): loaded only then
 * (`app/compensation/root-unwind.ts`); a lost lease or an interruption undoes nothing — another
 * instance goes on with the tree (#265). A pass's failure undoes before the root's record is failed
 * (#340 S7 3, `unwindingDeps`): while the undo runs the record stays `running`, so an instance that
 * stops or crashes mid-undo leaves it to the recovery sweep, which finishes it (PR 4).
 */

/**
 * What the tree's undo ran, for its error event (`ExecutionErrorEvent.compensations`) and its kept
 * record (#635); `undefined` until the undo ran.
 */
export interface EndedTreeUndo {
  compensations?: readonly CompensationRecord[];
  /** Set when a pass could not store a late step's write (H1, #1852): keep registry entries. */
  hasUnstoredWrites?: boolean;
  /** Set when held-stop state could not be verified so `ended-tree.ts` keeps the missing message. */
  isHeldStopMissing?: boolean;
  /** Shared `onInterrupted` cleanup start timestamp across `PassWait` and `passEnded` (#1341b, #1852). */
  cleanupBound?: SharedCleanupBound;
}

/**
 * The error the tree ends with once its open entries are undone — `ExecutionError.CompensationFailed` when
 * an undo failed, else `failure.error` (never a hand-over: its callers end the tree); `undo` gets
 * the records.
 */
export async function undoneTreeEnd<TError>(
  deps: AppDeps,
  state: TreeState,
  failure: {
    readonly error: TError;
    readonly signal: AbortSignal;
    readonly lease: FrameLease;
    /** `TreeMoveParts.isLook`: the undo waits for no other instance. */
    readonly isLook?: boolean | undefined;
    /** For an undo that ends a tree taken over (#1878); absent: its own pass undoes. */
    readonly takeover?: UndoTakeover;
  },
  undo: EndedTreeUndo,
): Promise<TError | ExecutionError.CompensationFailed> {
  // a stop undoes nothing (#1341b): what the tree had done stays, its undoable actions open.
  // #1852: ask held-stop first in every case — after an app.stop of a held tree, never undo.
  if (isStop(failure.error)) {
    undo.compensations = [];
    return failure.error;
  }
  const heldStop = await heldStopStatusOf(deps, {
    tenantId: state.tenantId,
    rootExecutionId: state.runId,
  });
  if (heldStop !== "clear") {
    const why =
      heldStop === "stopped"
        ? "the execution was stopped while its undo was held"
        : "held-stop state could not be verified (row or store missing); not undoing";
    const { leftUndone } = await lazyLoad(import("./compensation/left-undone.js"));
    if (heldStop === "missing") undo.isHeldStopMissing = true;
    undo.compensations = await leftUndone(deps, state, why);
    return failure.error;
  }
  const { unwoundTree } = await lazyLoad(import("./compensation/root-unwind.js"));
  const { error: cause, ...under } = failure;
  const call = { cause, ...under, cleanupBound: undo.cleanupBound };
  const unwind = () => unwoundTree(deps, state, call);
  const done = isCancelEnd(cause)
    ? await keptForNext({ ...state, log: deps.log }, "the end", unwind)
    : await unwind();
  undo.compensations = done.compensations;
  if (isCancelEnd(cause)) {
    const { toldCallsLeft } = await lazyLoad(import("./compensation/calls-left.js"));
    await toldCallsLeft(deps, treeOf(state), failure.lease);
  }
  return done.error;
}

/**
 * The run deps of one pass whose failure undoes the tree before the root's record is failed
 * (`CompensationParts.rootUnwind`); the undo stops on `at.signal` (a lost lease, the app's stop).
 */
export function unwindingDeps(
  deps: AppDeps,
  state: TreeState,
  at: {
    readonly signal: AbortSignal;
    readonly lease: FrameLease;
    readonly undo: EndedTreeUndo;
    readonly interrupted?: () => Promise<Error | undefined>;
    /**
     * Whether the holder's own token is under its tree's pause or hold fence (#1694): every write of
     * an undo under it would be refused as the pause. Absent: never.
     */
    readonly isFenced?: () => Promise<boolean>;
  },
): AppDeps {
  const { compensation } = deps;
  if (compensation === undefined) return deps;
  const rootUnwind = async (thrown: unknown): Promise<unknown> => {
    const error = await withReasonAsked(thrown, at.interrupted);
    // #1694: a fenced holder undoes nothing — it marks the undo under way (durable) and ends its pass
    // as the pause; whatever ended its run (a cancel, a failure) is ended at rest on a lease taken
    // anew, above the fence, its undo run there once (`deferred-end.ts`)
    if (!isStop(error) && (await at.isFenced?.()) === true) {
      const { markDeferredEnd } = await lazyLoad(import("./compensation/root-unwind.js"));
      await markDeferredEnd(deps, state, error);
      return deferredPause(pausedErrorOf(state.threadId, undefined, error), error);
    }
    return undoneTreeEnd(deps, state, { error, signal: at.signal, lease: at.lease }, at.undo);
  };
  const nothingLeft = async (kept: readonly CompensationEntry[]): Promise<void> => {
    const { assertNothingLeft } = await lazyLoad(import("./compensation/finish-check.js"));
    await assertNothingLeft(deps, state, { ...at, kept });
  };
  const { interrupted } = at;
  return { ...deps, compensation: { ...compensation, rootUnwind, interrupted, nothingLeft } };
}
