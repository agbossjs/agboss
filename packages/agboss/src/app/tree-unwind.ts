import { joinedSpend } from "../finops/pass-spend.js";
import type { UsageRecord } from "../finops/usage.js";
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
import { isPause, type ExecutionStoppedError } from "./lease-stopped.js";
import { treeOf } from "./tree-ends.js";
import type { TreeUnwindCall } from "./compensation/tree-undo-sites.js";
import { UndoStoppedError } from "../flow/runtime/compensation/stopped-tree.js";
import { reasonOfCause } from "../flow/runtime/compensation/unwinding-marks.js";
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
  /** Unknown-cost entries for non-undoable remote children still running after the wait bound (#1872 Option A). */
  unknownSpend?: readonly UsageRecord[];
}

/**
 * The error the tree ends with once its open entries are undone — `ExecutionError.CompensationFailed` when
 * an undo failed, else `failure.error` (never a hand-over: its callers end the tree); `undo` gets
 * the records.
 */
async function runTreeUnwind<TCause>(
  deps: AppDeps,
  state: TreeState,
  call: {
    readonly cause: TCause;
    readonly signal: AbortSignal;
    readonly lease: FrameLease;
    readonly isLook?: boolean | undefined;
    readonly takeover?: UndoTakeover;
    readonly cleanupBound?: SharedCleanupBound;
  },
) {
  const { unwoundTree } = await lazyLoad(import("./compensation/root-unwind.js"));
  const tree = treeOf(state);
  // Protect mirrored child entries when unwinding outside drainTree (endIfCancelled, endUnwindingIfFree, endedAtTake; #1934).
  const leaveRoot = deps.compensation?.registry.enterRoot(tree);
  try {
    const unwind = () => unwoundTree(deps, state, call);
    return isCancelEnd(call.cause)
      ? await keptForNext({ ...state, log: deps.log }, "the end", unwind)
      : await unwind();
  } finally {
    leaveRoot?.();
  }
}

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
    /** Entries whose undo already ran and failed in this takeover: do not run them again. */
    readonly alreadyFailed?: TreeUnwindCall<unknown>["alreadyFailed"];
  },
  undo: EndedTreeUndo,
): Promise<TError | ExecutionError.CompensationFailed | ExecutionStoppedError> {
  const { error: cause, ...under } = failure;
  const call = { cause, ...under, cleanupBound: undo.cleanupBound };
  // a stop undoes nothing (#1341b): what the tree had done stays — but the undo of a part begun before it is ended
  if (isStop(cause)) {
    undo.compensations = await stoppedPartsOf(deps, state, call);
    return cause;
  }
  const tree = treeOf(state);
  const heldStop = await heldStopStatusOf(deps, tree, failure.lease);
  if (heldStop !== "clear") {
    if (heldStop === "missing") {
      // M1 fail-closed (#1852): cannot read the held-stop store, so undo nothing and do not read it again.
      undo.isHeldStopMissing = true;
      return cause;
    }
    const { cutOffBy, leftUndone } = await lazyLoad(import("./compensation/left-undone.js"));
    const cut = (await cutOffBy(deps, state, failure.lease)) ?? { reason: reasonOfCause(cause) };
    undo.compensations = await leftUndone(deps, state, cut);
    return cause;
  }
  try {
    const done = await runTreeUnwind(deps, state, call);
    undo.compensations = done.compensations;
    recordUnknownSpend(undo, done.unknownSpend);
    if (isCancelEnd(cause)) {
      const { toldCallsLeft } = await lazyLoad(import("./compensation/calls-left.js"));
      await toldCallsLeft(deps, tree, failure.lease);
    }
    return done.error;
  } catch (error) {
    if (!(error instanceof UndoStoppedError)) throw error;
    // a stop was accepted before the undo began: the tree ends as stopped, not as what it failed with
    undo.compensations = await stoppedPartsOf(deps, state, call);
    return error;
  }
}

function recordUnknownSpend(
  undo: EndedTreeUndo,
  unknownSpend: readonly UsageRecord[] | undefined,
): void {
  if (unknownSpend !== undefined && unknownSpend.length > 0)
    undo.unknownSpend = joinedSpend(undo.unknownSpend ?? [], unknownSpend);
}

/** The parts of a stopped tree whose undo had begun, ended; a pause undoes and ends nothing. */
async function stoppedPartsOf(
  deps: AppDeps,
  state: TreeState,
  call: TreeUnwindCall<unknown>,
): Promise<readonly CompensationRecord[]> {
  if (isPause(call.cause)) return [];
  const { partsOfStopped } = await lazyLoad(import("./compensation/begun-parts.js"));
  return partsOfStopped(deps, state, call);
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
