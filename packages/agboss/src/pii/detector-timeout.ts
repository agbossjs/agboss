import type { Milliseconds } from "../units/index.js";
import { DEFAULT_PII_DETECTOR_TIMEOUT, isCustomPolicy } from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";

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
