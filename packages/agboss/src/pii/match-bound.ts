import { PiiError } from "../core/error-families/limit-errors.js";
import { isCustomPolicy, type PiiMatch, type PiiPolicyMeta } from "./pii-policy.decorator.js";
import type { PiiPolicySet } from "./policy-set.js";

/** What a project's detectors declared of the length of their matches (`maxMatchLength`), and the refusal of a longer one. */

const isRangeOf = (text: string, match: unknown): match is PiiMatch => {
  if (typeof match !== "object" || match === null) return false;
  const { start, end } = match as Partial<PiiMatch>;
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  return Number(start) >= 0 && Number(start) <= Number(end) && Number(end) <= text.length;
};

/** The answer with the numbers of each range read once: a range may be an object of the project's code, whose reading runs it. */
export const plainMatchesOf = (found: unknown): unknown =>
  Array.isArray(found)
    ? found.map((match: Partial<PiiMatch> | null | undefined) =>
        typeof match === "object" && match !== null
          ? { start: match.start, end: match.end }
          : match,
      )
    : found;

/**
 * What a project's detector answered, checked: a list of ranges inside the text, none longer than its policy declared (the mask cannot
 * place what lies beyond the bound it held back for). Anything else is a detector that failed: what it found is not known.
 */
export function checkedMatches(
  text: string,
  found: unknown,
  meta: PiiPolicyMeta,
  onViolation: ((policy: string) => void) | undefined,
): readonly PiiMatch[] {
  if (!Array.isArray(found) || !found.every((match: unknown) => isRangeOf(text, match)))
    throw new PiiError.DetectionFailed({
      message: `${meta.name}: findMatches answered no list of ranges inside the text`,
      usage: [],
    });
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
