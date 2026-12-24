import { StoreError } from "../core/error-families/store-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../core/unseal-error.js";
import { HeldStepError } from "../flow/runtime/hold-errors.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import { errorOfClass } from "./handed-over-error.js";

/** The `CheckpointUnsealError` an error is or is caused by (a graph may wrap what its saver throws, or gather several). */
export const unsealErrorOf = (error: unknown): CheckpointUnsealError | undefined =>
  errorOfClass(error, CheckpointUnsealError);

/** A stored outbound call that cannot be read (#1763): its row, or the result in it, is damaged; `cause` says where. */
export const damagedCall = (cause: Error): CheckpointUnsealError =>
  new CheckpointUnsealError({
    reason: UnsealReason.Malformed,
    subject: "an outbound call",
    cause,
  });

/**
 * Whether what holds the tree is an outbound call stored unsealed although there is a PII secret (0.1.3 stored every
 * call so): no secret helps, and a lift meets it again. A checkpoint value's error names no record as its cause.
 */
export function isUnsealedCall(error: unknown): boolean {
  const found = unsealErrorOf(error);
  return found?.reason === UnsealReason.Plain && found.cause instanceof StoreError.UnreadableRecord;
}

/** What an operator is told of a tree such a call holds: ids are the caller's, no value is in it. */
export const UNSEALED_CALL_ADVICE =
  "it needs an outbound call that was stored unsealed, by 0.1.3 or before the application had a PII secret: no PII secret helps, and a lifted hold comes back; look up in the other system what the call did, then stop the execution (app.stop); when its undo had begun, its record then lists the steps left undone (compensations)";

/** An error that is a hold, and why the tree is held by it. */
interface HoldFound {
  readonly error: Error;
  readonly reason: HoldReason;
}

/**
 * Every kind of error that is a hold: how it is found behind another, and its reason. **The one place that says so** — an
 * error added here is taken for a failure nowhere: not by `.onError`, a retry, a fallback, a tool's answer, an undo, a
 * join, a parent, nor a component that swallows it; its execution is held, listed, and lifted or stopped.
 */
const HOLD_KINDS: readonly ((error: unknown) => HoldFound | undefined)[] = [
  (error) => {
    const found = errorOfClass(error, HeldStepError);
    return found && { error: found, reason: found.reason };
  },
  (error) => {
    const found = unsealErrorOf(error);
    return found && { error: found, reason: HoldReason.CheckpointUnreadable };
  },
];

const holdFoundOf = (error: unknown): HoldFound | undefined => {
  for (const kind of HOLD_KINDS) {
    const found = kind(error);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * What calls for the framework's hold behind `error` (#1458, #1763): a step that must not run, or a sealed value no key
 * opens — a checkpoint's, or an outbound call's. It is no failure of the step, the tool, the undo, the child or the
 * branch that met it: whoever catches it throws it on, so the pass ends held and nothing takes its place.
 */
export const holdErrorOf = (error: unknown): Error | undefined => holdFoundOf(error)?.error;

/** The hold `cause` calls for: `undefined` when it is no reason to hold. */
export const holdReasonOf = (cause: unknown): HoldReason | undefined => holdFoundOf(cause)?.reason;
