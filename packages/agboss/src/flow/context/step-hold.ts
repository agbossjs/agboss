import { currentFrame } from "./frame.js";
import { assertNoHold } from "./frame-hold.js";

/** Keeps the hold `error` on the current step (#1763, `StepHold`): the first one it met. */
export function keepStepHold(error: Error): void {
  const frame = currentFrame();
  if (frame !== undefined) frame.hold.error ??= error;
}

/** What became of the calls is known, or is the workflow's own to decide: they hold the step no more. */
export function forgetUnknownCalls(identities: readonly string[]): void {
  const unknown = currentFrame()?.hold.unknown;
  for (const identity of identities) unknown?.delete(identity);
}

/**
 * Throws the hold the current step met, whoever caught it: nothing more is recorded, run or sent in this step — but the
 * call `of`, whose own outcome is not known: made again, it asks its recovery.
 */
export function assertStepNotHeld(of?: string): void {
  const frame = currentFrame();
  if (frame !== undefined) assertNoHold(frame.hold, of);
}

/** Throws the hold the step met, but none for a call of unknown outcome: which call is made now is not known yet. */
export function assertStepMayCall(): void {
  const met = currentFrame()?.hold.error;
  if (met !== undefined) throw met;
}
