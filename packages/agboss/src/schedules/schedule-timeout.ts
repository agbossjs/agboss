import { timeoutOn, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";

/** The time one evaluation of a schedule gives the project's own code (#1615): its calendar and its `buildInput` together. */

/** The calendar and `buildInput` ran past the schedule's `timeout`. */
export class ScheduleTimeoutError extends Error {
  override name = "ScheduleTimeoutError";

  constructor(timeout: Milliseconds) {
    super(
      `its calendar and buildInput took longer than ${String(timeout / 1000)} s: give the schedule a longer timeout, or fewer maxCalendarProbes when its calendar is slow`,
    );
  }
}

/** What an evaluation runs the project's code in. */
export interface EvaluationTime {
  /** Runs one piece of it: rejects when the time is up or the instance stops, even if the code goes on. */
  run<T>(work: () => Promise<T> | T): Promise<T>;
  /** Ends the timer. */
  release(): void;
}

/** The time of one evaluation, started now. */
export function evaluationTimeOf(
  clock: Clock,
  timeout: Milliseconds,
  stopping: AbortSignal,
): EvaluationTime {
  const timer = timeoutOn(clock, timeout, () => new ScheduleTimeoutError(timeout));
  const ends = AbortSignal.any([timer.signal, stopping]);
  return {
    release: timer.release,
    run: <T>(work: () => Promise<T> | T) =>
      new Promise<T>((resolve, reject) => {
        const cut = (): void => {
          reject(ends.reason as Error);
        };
        if (ends.aborted) {
          cut();
          return;
        }
        ends.addEventListener("abort", cut, { once: true });
        void Promise.resolve()
          .then(work)
          .then(resolve, reject)
          .finally(() => {
            ends.removeEventListener("abort", cut);
          });
      }),
  };
}
