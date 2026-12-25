import { isExecutionCancelled } from "../../core/execution-cancelled.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { ExecutionStoppedError, isPause } from "../../app/lease-stopped.js";
import { isHandedOver } from "../../app/handed-over-error.js";
import { InterruptReason } from "../../app/interrupt-types.js";
import { isGivenUp, isGivenUpEnd } from "./given-up-mark.js";

/**
 * Structured-concurrency cleanup of a step (#1341b): what `executionContext.onInterrupted(cleanup)`
 * registers is kept by the step's frame (a tool call's own frame inside its agent's) and run only when
 * the step is interrupted — never when it ends normally —, awaited, one after another in LIFO order
 * (the last resource acquired is released first), each under the async context of its registration,
 * and each failure reported (`onInterruptCleanupError`) without stopping the rest or failing the
 * execution. The frame runs them before it closes, so the lease is released and compensations start
 * only after they are done.
 */

/** A cleanup of an interrupted step: told why. */
export type InterruptCleanup = (reason: InterruptReason) => void | Promise<void>;

/** What a frame keeps of the cleanups registered in it. */
export interface InterruptCleanups {
  /** Registers `cleanup`, bound to the async context of this call. */
  readonly add: (cleanup: InterruptCleanup) => void;
  /** Whether any cleanup is registered (lets frames skip timers and waits when none is). */
  readonly hasAny: () => boolean;
  /** Runs them, newest first, for `reason`; every failure goes to `report`. */
  readonly run: (
    reason: InterruptReason,
    report: (reason: InterruptReason, error: unknown) => Promise<void> | void,
    /** Aborted when the bound of the cleanups passed: the ones not started yet are not run. */
    stop?: AbortSignal,
  ) => Promise<void>;
}

/** A function run in the async context it was made in. */
type Bound = <TResult>(work: () => TResult) => TResult;

export function interruptCleanups(): InterruptCleanups {
  const kept: { readonly cleanup: InterruptCleanup; readonly bound: Bound }[] = [];
  return {
    add: (cleanup) => {
      kept.push({ cleanup, bound: AsyncLocalStorage.snapshot() });
    },
    hasAny: () => kept.length > 0,
    run: async (reason, report, stop) => {
      // newest first, each one once: a cleanup that registers another meanwhile is not run again
      for (const { cleanup, bound } of kept.splice(0).reverse()) {
        if (stop?.aborted === true) return;
        try {
          await bound(() => cleanup(reason));
        } catch (error) {
          await Promise.resolve(report(reason, error)).catch((): undefined => undefined);
        }
      }
    },
  };
}

/** The reason a step was interrupted for, from what ended it; `undefined` for a failure or a normal end. */
export function interruptReasonOf(
  error: unknown,
  signal: AbortSignal,
  /** Execution-level signals (the run's own, the lease's) that outrank a branch drop when both aborted. */
  outerSignals?: readonly AbortSignal[],
): InterruptReason | undefined {
  if (isGivenUp(signal) || isGivenUpEnd(error)) return droppedReasonOf(error, signal, outerSignals);
  // what the step threw first; a step may answer an abort with an error of its own (`AbortError`)
  const aborted: unknown = signal.aborted ? (signal.reason as unknown) : undefined;
  return (
    toldBy(error) ?? toldBy(aborted) ?? outerReasonOf(outerSignals) ?? timeoutOf(error, signal)
  );
}

/**
 * The reason for a dropped branch (#1341): execution-level reasons and the step's own timeout
 * outrank `Dropped`, and `throwIfCancelled` inside a dropped branch's agent loop is not a cancel.
 */
function droppedReasonOf(
  error: unknown,
  signal: AbortSignal,
  outerSignals?: readonly AbortSignal[],
): InterruptReason {
  const outer = outerReasonOf(outerSignals);
  if (outer !== undefined) return outer;
  const hasOuterAbort = outerSignals?.some((each) => each.aborted && !isGivenUp(each)) ?? false;
  const thrown = isGivenUpEnd(error) ? undefined : toldBy(error);
  const ownError =
    thrown === InterruptReason.Cancelled && outerSignals !== undefined && !hasOuterAbort
      ? undefined
      : thrown;
  return ownError ?? timeoutOf(error, signal) ?? InterruptReason.Dropped;
}

/**
 * The execution-level reason among aborted non-given-up outer signals: any typed reason
 * (`Paused`, `Stopped`, `Cancelled`, `HandedOver`) wins over a raw abort (`DOMException`).
 */
function outerReasonOf(outerSignals?: readonly AbortSignal[]): InterruptReason | undefined {
  if (outerSignals === undefined) return undefined;
  let fallback: InterruptReason | undefined;
  for (const each of outerSignals) {
    if (!each.aborted || isGivenUp(each)) continue;
    const typed = toldBy(each.reason);
    if (typed !== undefined) return typed;
    fallback ??= InterruptReason.Cancelled;
  }
  return fallback;
}

/** The interruption a value names; `undefined` for any other. */
function toldBy(cause: unknown): InterruptReason | undefined {
  // a pause is a stop that parks (#1341c): its steps are told `Paused`, never `Stopped`
  if (isPause(cause)) return InterruptReason.Paused;
  if (cause instanceof ExecutionStoppedError) return InterruptReason.Stopped;
  if (isExecutionCancelled(cause)) return InterruptReason.Cancelled;
  if (isHandedOver(cause)) return InterruptReason.HandedOver;
  return undefined;
}

/** The codes of the errors a timeout of a tool call, code component or action throws/aborts with. */
const TIMEOUT_CODES: ReadonlySet<unknown> = new Set([
  "tool.timeout",
  "step.action.outcome-unknown",
  "step.code-timeout",
]);

/**
 * A timeout: the error carries a timeout code (`step.code-timeout`, `tool.timeout`,
 * `step.action.outcome-unknown`), the signal's reason says so — a timed out tool call ends with a
 * result, not an error —, or the step threw a `TimeoutError`.
 */
function timeoutOf(error: unknown, signal: AbortSignal): InterruptReason | undefined {
  const thrown = error as (Error & { readonly code?: unknown }) | undefined;
  if (TIMEOUT_CODES.has(thrown?.code)) return InterruptReason.TimedOut;
  if (!signal.aborted) return undefined;
  const reason = signal.reason as (Error & { readonly code?: unknown }) | undefined;
  const isTimeout =
    (error instanceof Error && error.name === "TimeoutError") ||
    reason?.name === "TimeoutError" ||
    TIMEOUT_CODES.has(reason?.code);
  return isTimeout ? InterruptReason.TimedOut : undefined;
}
