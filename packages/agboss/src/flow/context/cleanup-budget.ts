import { SHUTDOWN_TIMEOUT } from "../../application/limit-fields.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { Milliseconds } from "../../units/index.js";
import type { FrameServices } from "./frame.js";

/** One shared `shutdownTimeout` timer budget for a step and all its nested frames (#1341). */
export interface CleanupBudget {
  readonly over: AbortController;
  /** Open frames sharing this budget: `over` aborts only when the last one finishes. */
  refs: number;
  /** Active cleanup invocations on this budget: the timer ticks only while `running > 0`. */
  running: number;
  /** Remaining cleanup time in ms (initialized on first cleanup run). */
  remaining?: number;
  /** Monotonic timestamp when `running` moved from 0 to 1. */
  startedAt?: number;
  timerAbort?: AbortController;
  timer?: Promise<"timed-out">;
  timedOut?: boolean;
}

/** Resolved cleanup budget and ownership for one frame. */
export interface FrameBudget {
  readonly budget: CleanupBudget;
  readonly outerSignal: AbortSignal | undefined;
}

const nowOf = (services: FrameServices): number =>
  services.interruptBound?.now?.() ?? systemClock.monotonicNow();

/** Creates a fresh cleanup timer budget for an outermost frame. */
export const newCleanupBudget = (): CleanupBudget => ({
  over: new AbortController(),
  refs: 0,
  running: 0,
});

/** Resolves the shared cleanup budget for a frame and retains a ref until it closes. */
export function frameBudgetOf(
  outer:
    | {
        readonly cleanupBudget: CleanupBudget;
        readonly execution: { readonly signal: AbortSignal };
      }
    | undefined,
): FrameBudget {
  const budget = outer === undefined ? newCleanupBudget() : outer.cleanupBudget;
  budget.refs += 1;
  return { budget, outerSignal: outer?.execution.signal };
}

/** Releases one frame's ref; aborts the shared timer only once every sharing frame exited. */
export function releaseBudget(budget: CleanupBudget): void {
  budget.refs -= 1;
  if (budget.refs <= 0) {
    budget.timerAbort?.abort();
    budget.over.abort();
  }
}

/** Marks a cleanup as running and starts (or reuses) the shared timer for remaining time. */
export function enterCleanup(budget: CleanupBudget, services: FrameServices): Promise<"timed-out"> {
  budget.remaining ??= services.interruptBound?.timeout ?? SHUTDOWN_TIMEOUT;
  budget.running += 1;
  if (budget.timer !== undefined) return budget.timer;
  budget.startedAt = nowOf(services);
  const stop = new AbortController();
  budget.timerAbort = stop;
  const bound = services.interruptBound;
  const waiting =
    bound === undefined
      ? systemClock.sleep(budget.remaining as Milliseconds, stop.signal)
      : bound.sleep(budget.remaining, stop.signal);
  budget.timer = waiting.then(() => {
    if (!stop.signal.aborted && !budget.over.signal.aborted) {
      budget.remaining = 0;
      budget.timedOut = true;
      return "timed-out" as const;
    }
    return new Promise<never>(() => undefined);
  });
  return budget.timer;
}

/** Marks a cleanup finished; pauses the timer and deducts elapsed time once none runs. */
export function leaveCleanup(budget: CleanupBudget, services: FrameServices): void {
  budget.running = Math.max(0, budget.running - 1);
  if (budget.running > 0 || budget.timedOut === true) return;
  if (budget.startedAt !== undefined && budget.remaining !== undefined) {
    budget.remaining = Math.max(
      0,
      budget.remaining - Math.max(0, nowOf(services) - budget.startedAt),
    );
    budget.startedAt = undefined;
  }
  budget.timerAbort?.abort();
  budget.timerAbort = undefined;
  budget.timer = undefined;
}
