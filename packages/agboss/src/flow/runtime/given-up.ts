import { StepError } from "../../core/error-families/step-errors.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import { isFailedUndo } from "./failed-undo.js";

/**
 * What tells a child given up apart from a tree that ends (#1850). A launch that failed or was decided stops its other
 * branches, and a parent given up stops its children: their tree goes on, so whoever waits for such a child undoes it. A
 * cancel of the whole tree stops the same signals, but there the root undoes everything, once. The reason of the abort is
 * remembered, not changed: a step's own code sees the same `AbortError` as ever.
 */
const givenUp = new WeakSet<object>();

/** Aborts what runs for a child or a branch given up; `reason` as the signal shows it. */
export function giveUp(
  controller: AbortController,
  reason: object = new DOMException("This operation was aborted", "AbortError"),
): void {
  if (controller.signal.aborted) return;
  givenUp.add(reason);
  controller.abort(reason);
}

/** Whether a signal, or the one it follows, was aborted by `giveUp`. */
export function isGivenUp({ aborted, reason }: AbortSignal): boolean {
  return aborted && typeof reason === "object" && reason !== null && givenUp.has(reason as object);
}

/**
 * The end of a child given up, as its marks keep it and as another pass rebuilds it: the launch that gave it up may be
 * read by an instance that never aborted it, and there nothing else tells this end from a cancel of the tree.
 */
export function givenUpEnd(executionId: string): ExecutionCancelledError {
  const message = `child execution ${executionId} was given up by its parent`;
  return asGivenUp(new ExecutionCancelledError({ message }));
}

/** Remembers `error` as the end of a child given up. */
export function asGivenUp<TError extends object>(error: TError): TError {
  givenUp.add(error);
  return error;
}

/** Whether `error` is the end of a child given up. */
export const isGivenUpEnd = (error: unknown): boolean =>
  typeof error === "object" && error !== null && givenUp.has(error);

/** Whether a child that threw `error` was given up, by this pass or by one before it; a failed undo below it stays that (#1860). */
export const wasGivenUp = (error: unknown, signal: AbortSignal | undefined): boolean =>
  !isFailedUndo(error) && ((signal !== undefined && isGivenUp(signal)) || isGivenUpEnd(error));

/** Whether a step failed because its child had been given up by a pass before this one. */
export const isGivenUpChild = (error: unknown): boolean =>
  error instanceof StepError.Child && isGivenUpEnd(error.cause);
