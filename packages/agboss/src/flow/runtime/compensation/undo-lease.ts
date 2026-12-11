import { handedOverOf, recordedHandOver } from "../../../app/handed-over.js";
import { HandOverSite } from "../../../infrastructure/execution-audit-log.repository.js";
import type { FrameSpec } from "../../context/frame.js";
import type { UndoSite } from "./undo.js";

/**
 * An automatic undo under its tree's lease (#605, #640, #484 s07): entered as a step of the lease
 * — taken back first when it is yielded — and run only while its holder's own fence holds.
 */

/**
 * The undo runs only while its holder still holds the tree (#605): its own fence (#533, local, on
 * its monotonic clock), checked before the undo starts — a holder already past its lease reports no
 * `onCompensationStart` — and again right before the undo action (#640), after the awaited
 * observers, with nothing awaited between that check and `execute`, as before an outbound call's
 * `send`. A holder past its lease — frozen, its tree taken over, its expiry timer not fired yet —
 * undoes nothing: a hand-over at the undo, the new holder's undo the only one. What is left is the
 * undo action itself: from its start to its own write, which only a fenced write closes.
 */
export function assertUndoing(site: UndoSite, frame: FrameSpec): void {
  try {
    site.execution.lease?.assertHeld();
  } catch (error) {
    const handedOver = handedOverOf(error, site.execution.signal);
    if (handedOver !== undefined)
      throw recordedHandOver(handedOver, HandOverSite.Compensation, frame);
    throw error;
  }
}

/**
 * The undo entered as a step of its tree's lease (#484 s07): the parent of a failed remote child
 * undoes it while a sibling's remote child may still hold the lease yielded — the lease is taken
 * back first, as for any step. A lease taken over meanwhile is a hand-over at the undo, never a
 * failed undo; `undefined` where no lease is held (a unit runner).
 */
export async function enteredUndo(
  site: UndoSite,
  frame: FrameSpec,
): Promise<(() => void) | undefined> {
  try {
    return await site.execution.lease?.enterStep({ isUndo: true });
  } catch (error) {
    const handedOver = handedOverOf(error, site.execution.signal);
    if (handedOver !== undefined)
      throw recordedHandOver(handedOver, HandOverSite.Compensation, frame);
    throw error;
  }
}
