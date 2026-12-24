import { currentFrame } from "./frame.js";
import { assertNoHold } from "./frame-hold.js";

/** Keeps the hold `error` on the current step (#1763, `StepHold`): the first one it met. */
export function keepStepHold(error: Error): void {
  const frame = currentFrame();
  if (frame !== undefined) frame.hold.error ??= error;
}

/** Throws the hold the current step met, whoever caught it: nothing more is recorded, run or sent in this step. */
export function assertStepNotHeld(): void {
  const frame = currentFrame();
  if (frame !== undefined) assertNoHold(frame.hold);
}
