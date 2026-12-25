/**
 * A variant against control inside one hour of the rollups (#1665, ADR-0048): how many runs each side had and how many of
 * them had the event (an error, a spin, a guardrail block, a stalled pause). Comparing within an hour — never over the pooled
 * day — is what keeps a change of weights from confounding the rates (Simpson's paradox).
 */
export interface Stratum {
  readonly controlRuns: number;
  readonly controlEvents: number;
  readonly variantRuns: number;
  readonly variantEvents: number;
}

/** The runs of `strata` in the hours both sides ran in: the only ones a comparison is made of. */
export const matchedOf = (strata: readonly Stratum[]): readonly Stratum[] =>
  strata.filter((hour) => hour.controlRuns > 0 && hour.variantRuns > 0);

/** The variant's runs in the hours control ran too. */
export const matchedRunsOf = (strata: readonly Stratum[]): number =>
  matchedOf(strata).reduce((sum, hour) => sum + hour.variantRuns, 0);

/**
 * The Cochran–Mantel–Haenszel risk difference `Δ = Σ w_b (p_v,b − p_c,b) / Σ w_b`, `w_b = n_c n_v / (n_c + n_v)`, over the matched
 * hours: what a verdict's message says was seen. It decides nothing (`evidence.ts` does); `0` with no matched hour.
 */
export function stratifiedDifference(strata: readonly Stratum[]): number {
  let weight = 0;
  let weighted = 0;
  for (const hour of matchedOf(strata)) {
    const w = (hour.controlRuns * hour.variantRuns) / (hour.controlRuns + hour.variantRuns);
    weight += w;
    weighted += w * (hour.variantEvents / hour.variantRuns - hour.controlEvents / hour.controlRuns);
  }
  return weight === 0 ? 0 : weighted / weight;
}
