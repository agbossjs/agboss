import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { interruptErrorOf, interruptOf, markedInterruptStrictOf } from "./interrupt-requests.js";
import { nodeRecordIn } from "../flow/runtime/workflow-keys.js";
import { reportedResultOf, runResultOf } from "./result.js";
import { maskedPendingOf } from "./record-masks.js";
import { executionEventAt, observeLeg } from "./run-events.js";
import { leasedDeps, treeOf } from "./tree-ends.js";
import type { HeldPass, TreeCall, TreeMoveParts, TreePass, TreeState } from "./tree-move-types.js";
import { unwindingDeps } from "./tree-unwind.js";
import type { ExecutionOutput } from "./types.js";
import { cancelledOutputOf } from "./cancelled-output.js";
import { isPause } from "./lease-stopped.js";
import { parkedOutputOf } from "./parked-output.js";
import { heldOutputOf, raisedHold } from "./framework-hold.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { HoldReason } from "../infrastructure/execution-hold.js";
import { holdReasonOf } from "./hold-reason.js";
import { storedOutputOf } from "../pii/final-output-mask.js";
import { isFencedHolder } from "./fenced-holder.js";
import { deferredCauseOf, deferredOutput, isDeferredOutput } from "./deferred-end.js";

/**
 * One pass of a tree (`tree-moves.ts`), observed and settled while its lease is held; a cancel
 * request aborts it, and the pass then returns the cancelled output (#1341). A pass that fails undoes the tree's open undoable actions before the root's
 * record is failed and its error observed (#340 PR 3, S7 3) — `ExecutionErrorEvent.compensations`
 * lists what ran; the undo stops only on a lost lease or the app's stop, never on a cancel.
 */
export function observedPass(
  parts: TreeMoveParts,
  state: TreeState,
  call: TreeCall,
  held: HeldPass,
  pass: TreePass,
): Promise<ExecutionOutput> {
  const { deps, live, paused } = parts;
  const stops = [held.lease.signal, held.watch.signal];
  const caller = call.signal === undefined ? stops : [call.signal, ...stops];
  const { undo } = held;
  const withRecord = call.includeRecord === true || parts.onPassEnded !== undefined;
  const signal = AbortSignal.any([held.lease.signal, live.interruption]);
  const interrupted = interruptedOf(parts, state);
  // #1694: read only when the pass would undo — whether its token is under the tree's fence; a fence
  // that cannot be read is none (fail open): parking ends nothing, a fenced store refuses the undo itself
  const isFenced = () => isFencedHolder(parts.leases, treeOf(state), held.lease.token, false);
  const at = { signal, lease: held.lease, undo, interrupted, isFenced };
  const moving = unwindingDeps(leasedDeps(deps, held.lease), state, at);
  let passSignal: AbortSignal | undefined;
  const leg = async (): Promise<ExecutionOutput> => {
    try {
      const run = await live.track(state, AbortSignal.any(caller), (signal) => {
        passSignal = signal;
        return pass(moving, signal);
      });
      await paused.settle(run);
      const result = runResultOf(run, withRecord, (name) => nodeRecordIn(deps, name));
      return await reportedResultOf(result, deps, [run.startInput, run.contexts]);
    } catch (error) {
      // the framework cannot continue the tree safely (#1458): it is held, no step ran, nothing undone
      const holdReason = holdReasonOf(error);
      if (holdReason !== undefined)
        return heldPassOf(parts, moving, state, {
          ...{ reason: holdReason, error },
          isEnding: isCancelledBy(passSignal),
        });
      if (!isExecutionCancelled(error)) throw error;
      if (isPause(error)) return parkedPassOf(deps, state, error);
      // a cancel is an outcome, not a failure (#1341): its undo ran before this error, and the
      // call resolves cancelled — an undo that failed is `ExecutionError.CompensationFailed`, thrown on
      return cancelledOutputOf(deps, state, { cause: error, compensations: undo.compensations });
    }
  };
  return observeLeg(
    deps.observer,
    executionEventAt(state, deps),
    () => told(parts, heldAtTheEnd(held, leg)),
    () => undo.compensations ?? [],
    // a child's pause in the root's event: masked by the child's chain too (#1150)
    (pending) => maskedPendingOf(deps, pending),
    // the end event, and the A2A task written from it, hold the finish DTO's sensitive fields masked (#1301)
    (result) => maskedResultOutputOf(deps, result),
    // #1694: a deferred end is announced at rest, as the end it is — or as a pause, if the tree parks
    (result) => !isDeferredOutput(result),
  );
}

/**
 * An operator's pause parks the tree (#1341c): nothing undone, no record ended — the pass returns the paused output and
 * the drain writes the rest (`passesOf`). #1694: a fenced holder's failure or cancel, deferred to its rest, is never
 * announced as a pause.
 */
async function parkedPassOf(
  deps: TreeMoveParts["deps"],
  state: TreeState,
  error: Parameters<typeof parkedOutputOf>[2],
): Promise<ExecutionOutput> {
  const parked = await parkedOutputOf(deps, state, error);
  const cause = deferredCauseOf(error);
  return cause === undefined ? parked : deferredOutput(parked, cause);
}

/** Whether the pass was cancelled or stopped, so that it was ending its tree: a pause ends nothing. */
const isCancelledBy = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true && isExecutionCancelled(signal.reason) && !isPause(signal.reason);

/** The hold a pass met: why, the error that called for it, and whether the pass was ending its tree. */
interface MetHold {
  readonly reason: HoldReason;
  readonly error: unknown;
  readonly isEnding: boolean;
}

/**
 * The held output of a pass that met a hold: what the undo after it needs is kept first, under the pass's `moving` deps. A
 * pass that was ending its tree met it in its undo: marked so, or the sweep of unfinished cancels (#1152) would take the
 * cancel's standing request for one nobody carries out, undo again and hold the tree a second time (#1850).
 */
async function heldPassOf(
  parts: TreeMoveParts,
  moving: TreeMoveParts["deps"],
  state: TreeState,
  { reason, error, isEnding }: MetHold,
): Promise<ExecutionOutput> {
  const { keptEntries } = await lazyLoad(import("./compensation/kept-entries.js"));
  await keptEntries(moving, state);
  if (isEnding) {
    const { markUndoHeld } = await lazyLoad(import("./held-undo.js"));
    await markUndoHeld(parts, state, reason);
  }
  return heldOutputOf(parts.deps, state, await raisedHold(parts, state, reason, error));
}

/** The pass's output, told to who listens for every pass (#886, an eval attempt) before anyone goes on with it. */
async function told(
  parts: TreeMoveParts,
  ended: Promise<ExecutionOutput>,
): Promise<ExecutionOutput> {
  const result = await ended;
  parts.onPassEnded?.(result);
  return result;
}

/**
 * The leg's outcome, announced only while this pass still holds the tree (#597): a holder that
 * froze after the tree's end became durable — its lease taken over, the end announced by the
 * instance that recovered it — stops at its own fence (`assertHeld`, #533) with
 * `ExecutionLeaseLostError`, a hand-over: no `onExecutionEnd` / `onExecutionError` from it, its
 * call rejects. At most once: a holder frozen between this look and its observer call is the window.
 */
async function heldAtTheEnd(
  held: HeldPass,
  leg: () => Promise<ExecutionOutput>,
): Promise<ExecutionOutput> {
  let result: ExecutionOutput;
  try {
    result = await leg();
  } catch (error) {
    held.lease.assertHeld();
    throw error;
  }
  held.lease.assertHeld();
  return result;
}

/**
 * The cancel or stop the tree's lease row marks, as the error its execution ends with (#1341b); a store
 * error is thrown, a mark that cannot be read is not none (#1152).
 */
const interruptedOf =
  (parts: Pick<TreeMoveParts, "leases" | "trees">, state: TreeState) =>
  async (): Promise<Error | undefined> => {
    const tree = treeOf(state);
    // the key has the reason; the lease row's mark is the fallback of a request that died half way
    const request =
      (await interruptOf(parts.trees, tree, parts.leases)) ??
      (await markedInterruptStrictOf(parts.leases, tree));
    return request === undefined ? undefined : interruptErrorOf(request, state.threadId);
  };

/** A finished result's output with its finish DTO's sensitive fields masked; the result's own stays. */
const maskedResultOutputOf = (deps: TreeMoveParts["deps"], result: ExecutionOutput): unknown =>
  result.finish === undefined
    ? result.output
    : storedOutputOf(deps, result.finish.name, result.output);
