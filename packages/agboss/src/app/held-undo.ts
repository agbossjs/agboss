import { ExecutionError } from "../core/error-families/run-errors.js";
import { CallOutcomeUnknownError, EffectOutcomeUnknownError } from "../flow/runtime/hold-errors.js";
import type { FrameLease } from "../flow/context/frame.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { RequiredInputMissingError } from "../flow/runtime/hold-errors.js";
import { errorOfClass } from "./handed-over-error.js";
import { heldNow, heldOutputOf } from "./framework-hold.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { holdErrorOf, holdReasonOf, isUnsealedCall, UNSEALED_CALL_ADVICE } from "./hold-reason.js";
import { interruptCauseOf, isStop } from "./interrupt-requests.js";
import { isHeldUnread } from "./takeover-limit.js";
import { isOfTakeovers } from "./takeover-streak.js";
import { treeOf } from "./tree-ends.js";
import type { TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { PausedExecutionOutput } from "./types.js";

/**
 * An undo that cannot go on (#1763): an undo action met a hold — a stored outbound call nothing can read. The tree that
 * was ending is held like any other: the hold raised and listed, its record `paused` as `Held`, its undo still under way
 * (`@agboss/unwinding`, the undos done marked). A lift, or a cancel asked again, finishes the undo; `app.stop` ends the
 * tree and names in its record what is left undone. No sweep repeats the undo while the hold stands.
 */

/** The reserved key of a tree whose undo raised its hold: a sweep that finds the hold leaves the tree to it. */
export const UNDO_HELD_KEY = "@agboss/undo-held";

/** Marks the tree as held by its own undo, before the hold is raised: no sweep repeats the undo while the hold stands. */
export async function markUndoHeld(
  { trees }: Pick<TreeMoveParts, "trees">,
  state: TreeState,
  reason: HoldReason,
): Promise<void> {
  await trees.saveIfAbsentInTree(treeOf(state), UNDO_HELD_KEY, { reason });
}

type HeldUndoParts = Pick<TreeMoveParts, "deps" | "leases" | "trees">;

/** What lets a held undo go on. */
function wayOut(
  error: unknown,
  isStoredOtherwise: boolean,
  reason: HoldReason | undefined,
): string {
  // it names the actions and says what to look for (#1850)
  if (reason === HoldReason.EffectOutcomeUnknown) return holdErrorOf(error)?.message ?? reason;
  if (reason !== undefined && isOfTakeovers(reason))
    return `${holdErrorOf(error)?.message ?? reason}: find out why, then lift the hold`;
  return isStoredOtherwise
    ? "its undo reads a list that its checkpoint holds under a name another locale sorted — lift the hold and cancel it on an instance of the release that started it, under the same locale"
    : "its undo needs a stored outbound call that cannot be read — restore the PII secret or the row and lift the hold";
}

/** What an operator is told of a held undo, by what held it: names and numbers, never a value. */
export function adviceOf(error: unknown, reason?: HoldReason): string {
  if (isUnsealedCall(error)) return UNSEALED_CALL_ADVICE;
  const missing = errorOfClass(error, RequiredInputMissingError);
  if (missing?.isStoredOtherwise === false)
    return "its undo needs a value that its checkpoint does not hold: a lifted hold comes back; check by hand what the step did, then stop the execution (app.stop), which undoes nothing more and lists the steps left undone (compensations)";
  return `${wayOut(error, missing !== undefined, reason)}, or stop it (app.stop), which undoes nothing more`;
}

/** Holds the tree whose undo threw `error` and rejects with `HoldUndoBlocked`; an error that is no hold is thrown on. */
export async function undoHeld(
  parts: HeldUndoParts,
  state: TreeState,
  lease: FrameLease,
  error: unknown,
): Promise<never> {
  const reason = holdReasonOf(error);
  if (reason === undefined) throw error;
  // a cancel an operator's pause put off is ended here, by the instance that alone knows of the step it cut off
  const { keptEntries } = await lazyLoad(import("./compensation/kept-entries.js"));
  if (!isHeldUnread(error)) await keptEntries(parts.deps, state, lease);
  await markUndoHeld(parts, state, reason);
  await heldNow(parts, state, lease, reason, error);
  throw new ExecutionError.HoldUndoBlocked({
    message: `execution ${state.runId} is held: ${adviceOf(error, reason)}`,
    cause: error,
  });
}

/** Whether `error` is that of an undo that held its tree: the hold is raised, told and recorded already. */
export const isUndoHeld = (error: unknown): boolean =>
  error instanceof ExecutionError.HoldUndoBlocked && holdReasonOf(error) !== undefined;

/**
 * Whether the tree was held for calls alone (#1843): its cancel is taken and ends it once each call is settled, so its caller
 * is told that the undo is pending. Any other held undo needs a person before it can go on, and rejects the cancel.
 */
export function isHeldForCalls(error: unknown): boolean {
  if (!isUndoHeld(error)) return false;
  const held = holdErrorOf(error);
  return (
    held instanceof CallOutcomeUnknownError ||
    (held instanceof EffectOutcomeUnknownError && held.areCalls)
  );
}

/** The held output of a tree whose undo `error` says was held; any other error is thrown on. */
export async function heldUndoOutputOf(
  parts: Pick<HeldUndoParts, "deps">,
  state: TreeState,
  error: unknown,
): Promise<PausedExecutionOutput> {
  const reason = isUndoHeld(error) ? holdReasonOf(error) : undefined;
  if (reason === undefined) throw error;
  return heldOutputOf(parts.deps, state, { reason }, isHeldUnread(error));
}

/** A sweep's end of a tree: one whose undo was held is done with for now, told by its hold and not as a failure. */
export async function endedOrHeld(end: Promise<unknown>): Promise<void> {
  try {
    await end;
  } catch (error) {
    if (!isUndoHeld(error)) throw error;
  }
}

/**
 * Whether a tree at rest is frozen from outside, so that nothing wakes it: the framework's hold, or an operator's pause —
 * but not a pause made before the tree's end began: a tree whose undo was held and lifted is ending, and goes on to its end.
 */
export async function isFrozenAtRest(
  parts: Pick<HeldUndoParts, "leases" | "trees">,
  tree: ExecutionTree,
): Promise<boolean> {
  const { hold, pause } = await parts.leases.pauseOf(tree);
  if (hold !== undefined) return true;
  if (pause === undefined) return false;
  return (await parts.trees.findByIdInTree(tree, UNDO_HELD_KEY)) === undefined;
}

/** Whether a sweep leaves the tree alone: its undo raised the hold it still has, and no `app.stop` was asked since. */
export async function isLeftToItsHold(
  parts: Pick<HeldUndoParts, "leases" | "trees">,
  tree: ExecutionTree,
  threadId: string,
): Promise<boolean> {
  if ((await parts.leases.pauseOf(tree)).hold === undefined) return false;
  if ((await parts.trees.findByIdInTree(tree, UNDO_HELD_KEY)) === undefined) return false;
  return !isStop(await interruptCauseOf(parts, tree, threadId));
}
