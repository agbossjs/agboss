import type { InterruptReason } from "../../app/interrupt-types.js";
import type { ExecutionObserverManager } from "../../core/observer-manager.js";
import type { Milliseconds } from "../../units/index.js";
import type { FrameServices, FrameSpec } from "../context/frame.js";
import { nodeEventOf } from "../observers/execution-event.js";

/** What bounds and reports the cleanups of one frame. */
export interface InterruptParts {
  /** `executionLimits.shutdownTimeout`; absent outside an application: no bound. */
  readonly timeout: Milliseconds | undefined;
  /** The clock's. */
  readonly sleep: (delay: Milliseconds, signal?: AbortSignal) => Promise<void>;
  /** The clock's monotonic reading in ms (counts only active cleanup time, #1341). */
  readonly now?: () => number;
  readonly observer?: Pick<ExecutionObserverManager, "onInterruptCleanupError"> | undefined;
}

/**
 * The services of a frame's `onInterrupted` cleanups (#1341b): bounded by `shutdownTimeout`, and one
 * that threw or did not finish is told to the observers.
 */
export function interruptServicesOf(
  frame: FrameSpec,
  { timeout, sleep, now, observer }: InterruptParts,
): Pick<FrameServices, "interruptBound" | "interruptCleanupFailed"> {
  return {
    ...(timeout === undefined
      ? {}
      : {
          interruptBound: {
            timeout,
            sleep: (delay: number, signal?: AbortSignal) => sleep(delay as Milliseconds, signal),
            ...(now === undefined ? {} : { now }),
          },
        }),
    interruptCleanupFailed: (reason: InterruptReason, error: unknown) =>
      observer?.onInterruptCleanupError({
        ...nodeEventOf(frame),
        component: frame.step.component,
        reason,
        error,
      }) ?? Promise.resolve(),
  };
}
