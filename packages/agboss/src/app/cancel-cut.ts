import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { ExecutionCancelledError } from "../core/errors.js";
import { isHandedOver } from "./handed-over-error.js";
import { ExecutionStoppedError } from "./lease-stopped.js";

/*
 * What tells a cancel apart from the other ends of an execution's signal (#1843): what it cuts off is undone, so whoever
 * undoes must know which calls may have been carried out. Read by `flow/context/frame.ts`: this module must not reach it.
 */

/** Whether `signal` was aborted by a cancel, or because its child was given up: a stop or a pause undoes nothing. */
export const isCutByCancel = (signal: AbortSignal | undefined): boolean =>
  signal?.aborted === true && isCancelEnd(signal.reason);

/** A hand-over or stop reason passed on a caller's signal keeps its kind; any other abort cancels the run. */
const callerReasonOf = (cause: unknown): unknown =>
  isHandedOver(cause) || cause instanceof ExecutionStoppedError
    ? cause
    : new ExecutionCancelledError({ message: "the run was cancelled", cause });

/**
 * Runs `work` with a signal that `stops` or the caller's own signal aborts. The caller's is a cancel of the execution, whatever
 * its reason is, an `AbortController`'s or a timeout's — except a hand-over (`ApplicationStoppingError`, a recovery sweep's stop)
 * or a stop, which leave the tree alive.
 */
export async function withCallersCancel<TResult>(
  caller: AbortSignal | undefined,
  stops: readonly AbortSignal[],
  work: (signal: AbortSignal) => Promise<TResult>,
): Promise<TResult> {
  if (caller === undefined) return work(AbortSignal.any([...stops]));
  const cancel = new AbortController();
  const abort = (): void => {
    cancel.abort(callerReasonOf(caller.reason));
  };
  if (caller.aborted) abort();
  else caller.addEventListener("abort", abort, { once: true });
  try {
    return await work(AbortSignal.any([cancel.signal, ...stops]));
  } finally {
    caller.removeEventListener("abort", abort);
  }
}

/** Whether `cause` ends its tree as cancelled, so that what it did is undone. */
export const isCancelEnd = (cause: unknown): boolean =>
  isExecutionCancelled(cause) && !(cause instanceof ExecutionStoppedError);
