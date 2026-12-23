import { PiiError } from "../core/error-families/limit-errors.js";
import { isCustomPolicy, type PiiMatch, type PiiPolicyMeta } from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";

/** What a project's detectors declared of the length of their matches (`maxMatchLength`), and the refusal of a longer one. */

/** The refusal of a match longer than its policy declared: the mask cannot place what lies beyond the bound it held back for. */
export function checkedMatches(
  found: readonly PiiMatch[],
  meta: PiiPolicyMeta,
  onViolation: ((policy: string) => void) | undefined,
): readonly PiiMatch[] {
  const bound = isCustomPolicy(meta) ? meta.maxMatchLength : undefined;
  if (bound === undefined || found.every((match) => match.end - match.start <= bound)) return found;
  onViolation?.(meta.name);
  throw new PiiError.DetectionFailed({
    message: `${meta.name}: a match is longer than its maxMatchLength of ${String(bound)}`,
    usage: [],
  });
}

/** The `maxMatchLength` of a set: the largest bound, when every project detector declares one. */
export function matchBoundOf(set: PiiPolicySet): { readonly maxMatchLength?: number } {
  const customs = set.policies.flatMap((policy) =>
    isCustomPolicy(policy.meta) ? [policy.meta] : [],
  );
  const bounds = customs.flatMap((meta) =>
    meta.maxMatchLength === undefined ? [] : [meta.maxMatchLength],
  );
  return customs.length === 0 || bounds.length < customs.length
    ? {}
    : { maxMatchLength: Math.max(...bounds) };
}
