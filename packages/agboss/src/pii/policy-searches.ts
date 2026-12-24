import { isPaidError } from "../core/error-families/paid.js";
import { reportToFrame } from "../finops/report-to-frame.js";
import type { DetectionMode, PolicySearch, RuntimePiiPolicy } from "./runtime-policy.js";

/**
 * What every policy finds in `text`, together. One that fails refuses the text, as before; what the others' models
 * had been asked is paid for all the same, so it goes to the step before the failure does (review 0.1.4).
 */
export async function searchedBy(
  policies: readonly RuntimePiiPolicy[],
  text: string,
  mode: DetectionMode,
): Promise<PolicySearch> {
  const settled = await Promise.allSettled(policies.map((policy) => policy.find(text, mode)));
  const found = settled.filter((search) => search.status === "fulfilled").map(({ value }) => value);
  const usage = found.flatMap((search) => search.usage);
  const [failed, ...others] = settled.filter((search) => search.status === "rejected");
  if (failed === undefined) return { findings: found.flatMap((search) => search.findings), usage };
  // the failure thrown carries its own spend; another's would be lost with it
  const lost = others.flatMap(({ reason }) => (isPaidError(reason) ? reason.usage : []));
  reportToFrame([...usage, ...lost]);
  throw failed.reason;
}
