import {
  EffectUndoState,
  otherVisitOf,
  Reliance,
  type RelianceRequest,
} from "../infrastructure/effect-undo.js";
import { noteEffectUndoTarget } from "../infrastructure/effect-undo-read.js";
import { effectUndone } from "../infrastructure/idempotency-errors.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../infrastructure/outbound-call.repository.js";
import { makerOf, notMade } from "./outbound-call-maker.js";
import type { CallRun } from "./outbound-call-parts.js";
import type { MadeAttempt } from "./outbound-call-types.js";

/**
 * What another execution did, given to this one (#1621): only once the record says that this one relies on it. The execution that
 * made it asks the same record before it undoes it, so it never undoes what is relied on, and nothing undone is given.
 */

const undoneError = <TRequest, TResult>({ key }: CallRun<TRequest, TResult>) => {
  const error = effectUndone({ effect: key.name, businessKeyHash: key.businessKeyHash });
  noteEffectUndoTarget(error, { kind: "outbound", key });
  return error;
};

/**
 * Refuses an intent that is marked for its undo, before anything else is read of it: to the execution that made it, and to
 * everybody once the undo began. One an undo was refused for is still given to those who rely on it: `reliedUpon` decides.
 */
export function assertNotUndoneCall<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): void {
  const { undoState, status } = found;
  if (undoState === undefined) return;
  const isOwn = makerOf(run, found) === run.frame.execution.executionId;
  if (undoState === EffectUndoState.Begun || isOwn || status !== OutboundCallStatus.Completed)
    throw undoneError(run);
}

/**
 * How the call has to rely on what `made` says before it is given it; `undefined`: not at all, it is surely its own visit's. An
 * effect under a business key may be another execution's, or another visit's of this one: that one's undo must not run while
 * this one stands on it. An undo stands on nothing its own execution did.
 */
export function relianceFor<TRequest, TResult>(
  { key, frame }: CallRun<TRequest, TResult>,
  { by, step }: MadeAttempt,
): RelianceRequest | undefined {
  if (key.businessKey === undefined) return undefined;
  if (by !== frame.execution.executionId) return {};
  return key.isCompensation === true || otherVisitOf(key, step) === undefined
    ? undefined
    : { isOwnExecution: true };
}

/**
 * Notes that the call relies on the completed attempt of `attemptOwner`, right before it is given what that one did;
 * the record as that note found it. `undefined`: the record went or was made anew meanwhile, so nothing may be given.
 */
export async function reliedUpon<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attemptOwner: string,
  request: RelianceRequest,
): Promise<OutboundCallRecord | undefined> {
  const answer = await run.parts.repository.relyOn(run.key, request);
  if (answer.reliance === Reliance.Undone) {
    // refused: the step was given nothing of it
    notMade(run);
    throw undoneError(run);
  }
  if (
    answer.reliance === Reliance.Relied &&
    answer.record.status === OutboundCallStatus.Completed &&
    answer.record.attemptOwner === attemptOwner
  )
    return answer.record;
  notMade(run);
  return undefined;
}
