import { OutboundCallError } from "../core/error-families/effect-errors.js";
import { errorRecordOf } from "../core/error-record.js";
import { actionDeclarationOf, undoOf } from "../flow/analyse/compensation.js";
import type { Frame } from "../flow/context/frame.js";
import type { UnknownCall } from "../flow/context/frame-hold.js";
import { stepIdentityOf } from "../infrastructure/step-rows.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call.repository.js";
import { isCutByCancel } from "./cancel-cut.js";
import { interruptFencedOf, isHandedOver } from "./handed-over.js";
import { unreconciledError } from "./outbound-call-errors.js";
import { unreconciledOf, type Unreconciled } from "./outbound-call-endings.js";
import type { CallRun } from "./outbound-call-parts.js";

/**
 * What a call of unknown outcome does to the step that made it (#1843, `onUnknown`): the step remembers it, so that it
 * ends held, whatever its component makes of the error — unless the same call, made again in the step, learns the outcome.
 */

/** The errors that say how the call ended: nothing about it is unknown any more. */
const isSettled = (error: unknown): boolean =>
  error instanceof OutboundCallError.NotExecuted ||
  error instanceof OutboundCallError.ResultNotStored;

/** The call leaves now, or an attempt of it was found pending: from here on it is unknown, until its end is learned. */
export function mayBeCarriedOut<TRequest, TResult>(run: CallRun<TRequest, TResult>): void {
  run.answer.sentAs = run.idempotencyKey;
  if (run.options.onUnknown === "fail") return;
  const error = new Error(`the step ended before outbound call "${run.key.name}" did`);
  run.frame.underWay.set(stepIdentityOf(run.key), () =>
    unknownCallOf(run, afterSending(run, error)),
  );
}

/** The call was answered, or is known to have ended. */
export function outcomeKnown<TRequest, TResult>(run: CallRun<TRequest, TResult>): void {
  const identity = stepIdentityOf(run.key);
  Reflect.deleteProperty(run.answer, "sentAs");
  run.frame.underWay.delete(identity);
  run.frame.hold.unknown?.delete(identity);
  run.frame.unknownOutbound.delete(identity);
}

/** Whether the call holds its step now: nobody knew what became of it when its step ended. */
export function isHeldFor<TRequest, TResult>(run: CallRun<TRequest, TResult>): boolean {
  const { hold, underWay, whole } = run.frame;
  const identity = stepIdentityOf(run.key);
  // cancelled while it is out, the tree may be held for it before its step ends
  return hold.unknown?.has(identity) === true || (isCutByCancel(whole) && underWay.has(identity));
}

/** The key of the frame's step when an undo depends on what the step did: its action has one, or the step is an undo itself. */
const undoneStepOf = ({ step }: Pick<Frame, "step">): string | undefined =>
  step.compensates !== undefined || undoOf(step.component.type) !== undefined
    ? step.idempotencyKey
    : undefined;

/** The call may have been carried out, and `cause` ended it before its end was recorded. */
const afterSending = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  cause: unknown,
): OutboundCallError.Unreconciled =>
  unreconciledError({
    call: run.key.name,
    target: run.options.target,
    operation: run.options.operation,
    idempotencyKey: run.answer.sentAs ?? run.idempotencyKey,
    reason: "attempt.unknown",
    detail: `its end was not recorded (${errorRecordOf(cause).code})`,
    cause,
  });

/** Whether the step, run again, asks the other system how the call ended: an action's own call, never an undo's or a tool's. */
const isAskableIn = <TRequest, TResult>({ frame, options }: CallRun<TRequest, TResult>): boolean =>
  options.isLookup &&
  frame.step.compensates === undefined &&
  actionDeclarationOf(frame.step.component.type) !== undefined;

const unknownCallOf = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: OutboundCallError.Unreconciled,
): UnknownCall => ({
  identity: stepIdentityOf(run.key),
  name: run.key.name,
  executionId: run.frame.execution.executionId,
  callId: error.idempotencyKey,
  undoOf: undoneStepOf(run.frame),
  ...(isAskableIn(run) ? { isAskable: true } : {}),
  error,
});

/**
 * Whether `error` ends the whole execution or hands it over: whoever takes the tree finds the intent pending, and asks. Not
 * after a cancel: nobody runs the step again, and what became of the call decides what is left to undo.
 */
const isExecutionOver = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: unknown,
): boolean =>
  !isCutByCancel(run.frame.whole) &&
  (run.frame.whole.aborted || isHandedOver(error) || interruptFencedOf(error) !== undefined);

/** Remembers the call when `error` leaves its outcome unknown; forgets it when it says how the call ended. */
export function outcomeAfter<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: unknown,
): void {
  if (isSettled(error) || run.answer.isFailed === true) {
    outcomeKnown(run);
    return;
  }
  const identity = stepIdentityOf(run.key);
  run.frame.underWay.delete(identity);
  const unknown = unknownBy(run, error);
  // record unknown outbound call id even for `onUnknown: "fail"` so the tool repeat guard refuses retries (#1843)
  if (unknown !== undefined && !isExecutionOver(run, error))
    run.frame.unknownOutbound.set(identity, unknown.idempotencyKey);
  if (run.options.onUnknown === "fail" || isExecutionOver(run, error)) return;
  // nothing left: an error before the request went out is the step's own
  if (unknown === undefined) return;
  const { hold } = run.frame;
  (hold.unknown ??= new Map()).set(identity, unknownCallOf(run, unknown));
}

/** Why nobody knows what became of the call; `undefined` when it never left. */
function unknownBy<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: unknown,
): OutboundCallError.Unreconciled | undefined {
  if (error instanceof OutboundCallError.Unreconciled) return error;
  if (run.answer.unknown !== undefined) return run.answer.unknown;
  return run.answer.sentAs === undefined ? undefined : afterSending(run, error);
}

/** Whether another call, an answer or an operator moved the call on since it was read as `found`. */
async function isMovedOn<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
): Promise<boolean> {
  try {
    const now = await run.parts.repository.findByKey(run.key);
    return (
      now !== undefined && (now.status !== found.status || now.attemptOwner !== found.attemptOwner)
    );
  } catch {
    // not readable now: what the lookup said stands, and the call's outcome is not known
    return false;
  }
}

/**
 * The lookup of `found` settled nothing: `OutboundCallError.Unreconciled` — or `undefined` when the call was settled while
 * the lookup ran, so that it is read again instead of holding the step for an outcome that is known.
 */
export async function unsettledBy<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  why: Unreconciled,
): Promise<undefined> {
  if (await isMovedOn(run, found)) return undefined;
  throw await unreconciledOf(run, found, why);
}
