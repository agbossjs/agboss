import { isHandedOver } from "../../app/handed-over-error.js";

/*
 * What a frame keeps of a hold (#1763), apart from the calls that ask the current frame (`step-hold.ts`): `frame.ts`
 * needs it, so this module must not reach `frame.ts` (an import cycle, as in `handed-over-error.ts`).
 */

/**
 * A hold a step met (#1763), kept for the whole of its tree's open frames: a component may catch the error and go on, so
 * the frame remembers it — every later `Idempotency` call of the step is refused with it, and the step ends with it
 * whatever the component returned or threw instead.
 */
export interface StepHold {
  error?: Error;
}

/** Throws the hold the step met, whoever caught it. */
export function assertNoHold(hold: StepHold): void {
  if (hold.error !== undefined) throw hold.error;
}

/**
 * What a frame ends with: the hold its step met instead of the error it threw — unless the step was handed over or its
 * execution aborted (a cancel, a stop, a pause), which end the pass their own way.
 */
export const heldEndOf = (hold: StepHold, error: unknown, signal: AbortSignal): unknown =>
  signal.aborted || isHandedOver(error) ? error : (hold.error ?? error);
