import { ExecutionLeaseLostError } from "../../../app/lease-lost.js";
import { isHandedOver } from "../../../app/handed-over.js";
import { errorRecordOf } from "../../../core/error-record.js";
import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { StepError } from "../../../core/error-families/step-errors.js";
import { currentFrame } from "../../context/frame.js";
import { stepRecordOf } from "../../observers/execution-event.js";
import { ActionCallStatus, type ActionCallRecord } from "../action-calls.js";
import { passesThrough } from "../errors.js";
import type { Clock } from "../../../infrastructure/clock.js";
import type { NodeValue } from "../scope.js";

/**
 * The record of one action visit (#1586): made when the visit ends, handed to its step's frame services
 * (`recordActionCall`), which keep it with the visit — a failed visit's too, with its failure. A hand-over, a lost
 * lease, a cancel, a limit and a pause are no failure of the action and record nothing, as for a tool call.
 */

/** Whether `error` ended the visit without the action having failed. */
const isNoActionFailure = (error: unknown): boolean =>
  passesThrough(error) ||
  isHandedOver(error) ||
  error instanceof ExecutionLeaseLostError ||
  error instanceof ExecutionError.Fenced;

/** What an action's visit reports when it ends: given the step's frame at that moment. */
export interface ActionRecording {
  /** The visit ended with `error` (a hand-over and the like record nothing). */
  readonly failed: (error: unknown) => void;
  /**
   * The visit's result checked by `check`, which gives the value it writes (`undefined` for a void action): the visit
   * recorded as succeeded with it, or — when the check throws — as failed, the error thrown on.
   */
  readonly valued: (check: () => NodeValue | undefined) => NodeValue | undefined;
}

/** The recorder of the visit that begins now, in the current step's frame, and read `input`. */
export function recordingOf(
  input: Readonly<Record<string, unknown>>,
  clock: Pick<Clock, "now">,
): ActionRecording {
  const startedAt = clock.now();
  const frame = currentFrame();
  const report = (rest: Pick<ActionCallRecord, "status"> & Partial<ActionCallRecord>): void => {
    frame?.services.recordActionCall?.({
      step: stepRecordOf(frame.step),
      input,
      startedAt: startedAt.toISOString(),
      endedAt: clock.now().toISOString(),
      ...rest,
    });
  };
  const failed = (error: unknown): void => {
    if (isNoActionFailure(error)) return;
    const isTimeout = error instanceof StepError.ActionOutcomeUnknown;
    report({
      status: isTimeout ? ActionCallStatus.TimedOut : ActionCallStatus.Failed,
      error: errorRecordOf(error),
    });
  };
  const valued = (check: () => NodeValue | undefined): NodeValue | undefined => {
    let value: NodeValue | undefined;
    try {
      value = check();
    } catch (error) {
      failed(error);
      throw error;
    }
    report({
      status: ActionCallStatus.Succeeded,
      ...(value === undefined ? {} : { output: value.value }),
      ...(value?.variant === undefined ? {} : { variant: value.variant }),
    });
    return value;
  };
  return { failed, valued };
}
