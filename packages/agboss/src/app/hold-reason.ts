import { CheckpointUnsealError } from "../core/unseal-error.js";
import { HeldStepError } from "../flow/runtime/hold-errors.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { errorOfClass } from "./handed-over-error.js";

/** The `CheckpointUnsealError` an error is or is caused by (a graph may wrap what its saver throws, or gather several). */
export const unsealErrorOf = (error: unknown): CheckpointUnsealError | undefined =>
  errorOfClass(error, CheckpointUnsealError);

/**
 * What calls for the framework's hold behind `error` (#1458, #1763): a step that must not run, or a sealed value no key
 * opens — a checkpoint's, or an outbound call's. It is no failure of the step, the tool, the undo, the child or the
 * branch that met it: whoever catches it throws it on, so the pass ends held and nothing takes its place.
 */
export const holdErrorOf = (error: unknown): HeldStepError | CheckpointUnsealError | undefined =>
  errorOfClass(error, HeldStepError) ?? unsealErrorOf(error);

/** The hold `cause` calls for: `undefined` when it is no reason to hold. */
export function holdReasonOf(cause: unknown): HoldReason | undefined {
  const found = holdErrorOf(cause);
  if (found === undefined) return undefined;
  return found instanceof HeldStepError ? found.reason : HoldReason.CheckpointUnreadable;
}
