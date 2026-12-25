import { effectMadeBy, noteDeclined, noteEffect } from "../flow/context/effect-makers.js";
import { keyedEffectOf, KeyedEffectKind } from "../flow/context/keyed-effects.js";
import { makerOfAttempt } from "../infrastructure/attempt-owner.js";
import { otherVisitOf } from "../infrastructure/effect-undo.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call.repository.js";
import type { CallRun } from "./outbound-call-parts.js";
import type { MadeAttempt } from "./outbound-call-types.js";

/** Whose effect an outbound call is, as its step notes it (#1621). */

/**
 * The execution whose effect the current attempt of `found` is, for the step that found it (#1621); `undefined`: not known. A
 * step's own key names the execution that owns the step, so its call is always that one's.
 */
export const makerOf = <TRequest, TResult>(
  { key, frame }: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): string | undefined => attemptOf({ key, frame }, found).by;

/** The current attempt of `found`, and who made it, as the step that found it is told. */
export function attemptOf<TRequest, TResult>(
  { key, frame }: Pick<CallRun<TRequest, TResult>, "key" | "frame">,
  found: OutboundCallRecord,
): MadeAttempt {
  const { executionId } = frame.execution;
  const { attemptOwner } = found;
  if (key.businessKey === undefined) return { by: executionId, attemptOwner };
  const { executionId: by, step } = makerOfAttempt(found, executionId);
  return { by, attemptOwner, step };
}

/**
 * Notes that the effect of the call is the execution `by`'s (`undefined`: not known), made by the attempt of `attemptOwner`, for
 * the step that made the call and for a call that joins it (#1621). The last note of a call counts.
 */
export function madeBy<TRequest, TResult>(
  { answer, frame, key }: CallRun<TRequest, TResult>,
  { by, attemptOwner, step }: MadeAttempt,
): void {
  answer.made?.takenBack();
  answer.declined = undefined;
  const other = by === frame.execution.executionId ? otherVisitOf(key, step) : undefined;
  const keyed = keyedEffectOf(key, KeyedEffectKind.Call, attemptOwner, other);
  const takenBack = noteEffect(frame, effectMadeBy(frame, key.name, by, keyed));
  answer.made = { by, attemptOwner, step, takenBack };
}

/** `madeBy` of an intent as it was read. */
export const madeAsFound = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): void => {
  madeBy(run, attemptOf(run, found));
};

/** The other system refused the attempt of `attemptOwner` for certain: no effect, but the step tried under the key (#1621). */
export function declinedBy<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attemptOwner: string,
): void {
  notMade(run);
  const keyed = keyedEffectOf(run.key, KeyedEffectKind.Call, attemptOwner);
  if (keyed === undefined) return;
  noteDeclined(run.frame, keyed);
  run.answer.declined = { by: run.frame.execution.executionId, attemptOwner };
}

/** The other system certainly did not carry the call out: its step has no effect of it. */
export function notMade<TRequest, TResult>({ answer }: CallRun<TRequest, TResult>): void {
  answer.made?.takenBack();
  answer.made = undefined;
}
