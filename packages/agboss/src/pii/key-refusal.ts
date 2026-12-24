import { PiiError } from "../core/error-families/limit-errors.js";
import type { UsageRecord } from "../finops/usage.js";
import type { PiiFinding } from "./masking.js";

/**
 * The refusal of a call for what was found in the name of an object's field: it names the rule — the policy, or the `sensitive` field
 * whose value it is — and never the key, which holds the value.
 */
export function keyRefusalOf(
  { label, policy }: PiiFinding,
  usage: readonly UsageRecord[],
  isPolicy: boolean,
): PiiError.Refused {
  const rule = isPolicy ? `the PII policy ${policy}` : `the sensitive field ${label}`;
  return new PiiError.Refused({
    piiKind: label,
    refusal: `a key of an object matches ${rule} (<${label}>): the call is refused — keep such a value in a field, not in a field's name`,
    usage,
  });
}

/** The refusal of a new call whose key is a surrogate the model read in the history: what it stands for is told to no one, so no tool gets it. */
export const surrogateKeyRefusalOf = (usage: readonly UsageRecord[]): PiiError.Refused =>
  new PiiError.Refused({
    piiKind: "surrogate-key",
    refusal:
      "a key of an object stands for a hidden value: the call is refused — keep such a value in a field, not in a field's name",
    usage,
  });
