import { COMPENSATION_TIMEOUT } from "../flow/compensation.js";
import { hours, seconds, type Milliseconds } from "../units/index.js";
import type { ApplicationOptions } from "./application.js";
import { maxTakeoversOf } from "./recovery-options.js";

/** The default of how long a stop waits for the running executions (#265). */
export const SHUTDOWN_TIMEOUT: Milliseconds = seconds(25);

/** The defaults of how long a look of the recovery sweep waits for the erasures it finishes, and of the longest pause between two tries of one (#1400). */
const ERASURE_LOOK_TIMEOUT: Milliseconds = seconds(10);
const MAX_ERASURE_RETRY_PAUSE: Milliseconds = hours(6);

/** What `@Application({ executionLimits })` leaves of the instance's limits, as the assembled application keeps them. */
export function limitFieldsOf(options: ApplicationOptions): {
  readonly shutdownTimeout: Milliseconds;
  readonly compensationTimeout: Milliseconds;
  readonly erasureLookTimeout: Milliseconds;
  readonly maxErasureRetryPause: Milliseconds;
  readonly maxConcurrentSteps?: number;
  /** `@Application({ recovery: { maxTakeovers } })` (#1878); absent: no limit. */
  readonly maxTakeovers?: number;
  readonly maxAnswerTakes?: number;
} {
  const limits = options.executionLimits ?? {};
  const maxTakeovers = maxTakeoversOf(options);
  return {
    shutdownTimeout: limits.shutdownTimeout ?? SHUTDOWN_TIMEOUT,
    compensationTimeout: limits.compensationTimeout ?? COMPENSATION_TIMEOUT,
    erasureLookTimeout: limits.erasureLookTimeout ?? ERASURE_LOOK_TIMEOUT,
    maxErasureRetryPause: limits.maxErasureRetryPause ?? MAX_ERASURE_RETRY_PAUSE,
    ...(limits.maxConcurrentSteps === undefined
      ? {}
      : { maxConcurrentSteps: limits.maxConcurrentSteps }),
    ...(maxTakeovers === undefined ? {} : { maxTakeovers }),
    ...(limits.maxAnswerTakes === undefined ? {} : { maxAnswerTakes: limits.maxAnswerTakes }),
  };
}
