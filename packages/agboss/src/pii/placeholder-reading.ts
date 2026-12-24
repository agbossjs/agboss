import { keepingSpend } from "../finops/report-to-frame.js";
import type { UsageRecord } from "../finops/usage.js";
import type { PiiPolicySet } from "./policy-set.js";
import { DetectionMode } from "./runtime-policy.js";

/** Texts masked with placeholders only, and what masking them cost. */
export interface PlaceholderReading {
  readonly texts: readonly string[];
  readonly usage: readonly UsageRecord[];
}

/**
 * Texts as an embedding of the agent's work reads them (#1713): through the same policies as its
 * model, every value its kind's placeholder (`<email>`), never a token — the same text masks the same
 * way in every run and on every instance, so what was indexed is found again. A block rule refuses
 * (`PiiError.Refused`); a detector that fails or times out throws: nothing is embedded unmasked.
 */
export async function placeholderReadingOf(
  set: PiiPolicySet,
  texts: readonly string[],
): Promise<PlaceholderReading> {
  const usage: UsageRecord[] = [];
  const masked: string[] = [];
  for (const text of texts) {
    const one = await keepingSpend(
      () => usage,
      () => set.mask(text, {}, DetectionMode.WithModel, true),
    );
    usage.push(...one.usage);
    const refused = await set.refusalError(one.masked.blocked, usage);
    if (refused !== undefined) throw refused;
    masked.push(one.masked.text);
  }
  return { texts: masked, usage };
}
