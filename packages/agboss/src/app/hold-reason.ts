import { HeldStepError } from "../flow/runtime/hold-errors.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { CheckpointUnsealError } from "./sealed-checkpointer.js";

/** The `CheckpointUnsealError` an error is or is caused by (a graph may wrap what its saver throws). */
export function unsealErrorOf(error: unknown): CheckpointUnsealError | undefined {
  for (let current: unknown = error; current instanceof Error; current = current.cause)
    if (current instanceof CheckpointUnsealError) return current;
  return undefined;
}

/** The hold `cause` calls for: `undefined` when it is no reason to hold. */
export function holdReasonOf(cause: unknown): HoldReason | undefined {
  for (let current: unknown = cause; current instanceof Error; current = current.cause)
    if (current instanceof HeldStepError) return current.reason;
  return unsealErrorOf(cause) === undefined ? undefined : HoldReason.CheckpointUnreadable;
}
