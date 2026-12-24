import { PiiError } from "../core/error-families/limit-errors.js";
import { SystemClock, timeoutOn, type Clock } from "../infrastructure/clock.js";
import type { Milliseconds } from "../units/index.js";
import {
  DEFAULT_PII_DETECTOR_TIMEOUT,
  isCustomPolicy,
  type PiiPolicyMeta,
} from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";

/** The bound of one policy's detector (or refusal text) at the model boundary (#1685): its `timeout`, else the default. */
export function policyTimeoutOf(meta: PiiPolicyMeta): Milliseconds {
  return (isCustomPolicy(meta) ? meta.timeout : undefined) ?? DEFAULT_PII_DETECTOR_TIMEOUT;
}

/**
 * The longest a project's own detector may take for one log entry (#1610): the largest `timeout` of the
 * custom policies in `set`, `DEFAULT_PII_DETECTOR_TIMEOUT` for one that sets none.
 */
export function detectorTimeoutOf(set: PiiPolicySet): Milliseconds {
  const timeouts = set.policies.flatMap((policy) =>
    isCustomPolicy(policy.meta) ? [policy.meta.timeout ?? DEFAULT_PII_DETECTOR_TIMEOUT] : [],
  );
  return timeouts.length === 0
    ? DEFAULT_PII_DETECTOR_TIMEOUT
    : (Math.max(...timeouts) as Milliseconds);
}

/** What an entry's text and attributes become when the mask throws, answers with a wrong shape or runs out of time. */
export const MASK_FAILED = "<masked: the PII mask failed>";

/** The clock a detector's bound runs on when the caller names none: the system's. */
export const SYSTEM_CLOCK: Clock = new SystemClock();

/**
 * `work` bounded by `delay` on `clock` (#1685): past it the result is `onTimeout()`'s error, and whatever
 * `work` answers or throws later is swallowed — a stuck detector never holds the caller.
 */
export function boundedDetector<TResult>(
  clock: Clock,
  delay: Milliseconds,
  work: () => TResult | Promise<TResult>,
  onTimeout: () => Error,
): Promise<TResult> {
  return new Promise<TResult>((resolve, reject) => {
    const timeout = timeoutOn(clock, delay, onTimeout);
    timeout.signal.addEventListener("abort", () => {
      reject(timeout.signal.reason as Error);
    });
    void Promise.resolve()
      .then(work)
      .then(
        (done) => {
          timeout.release();
          resolve(done);
        },
        (error: unknown) => {
          timeout.release();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
  });
}

/** The refusal of a model call whose project detector (or refusal text) did not answer in time (#1685). */
export const detectorTimedOut = (policy: string): PiiError.DetectionFailed =>
  new PiiError.DetectionFailed({
    message: `${policy}: the PII policy did not answer in time`,
    usage: [],
  });

/**
 * What a project's code answers, its errors replaced: one may quote the text it was given, and the caller of the workflow gets the
 * error. It names the policy, without the detector's message and cause.
 */
export async function answerOf<TAnswer>(
  policy: string,
  work: () => TAnswer | Promise<TAnswer>,
): Promise<TAnswer> {
  try {
    return await work();
  } catch {
    throw new PiiError.DetectionFailed({ message: `${policy}: the PII policy failed`, usage: [] });
  }
}
