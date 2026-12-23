import { normalCdf, normalQuantile } from "./normal.js";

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

/** The difference `rate(variant) − rate(control)` over the hours both sides ran in. */
export interface StratifiedDifference {
  readonly difference: number;
  /** The variance of `difference`; infinite when no hour had both sides. */
  readonly variance: number;
  /** `Σ w`, the weights summed: `0` when no hour had both sides. */
  readonly weight: number;
  /** The hours that counted. */
  readonly strata: number;
  /** The runs of the hours that counted. */
  readonly runs: { readonly control: number; readonly variant: number };
}

/** A rate with one event and one non-event added to each side: never 0 or 1, so a variance never vanishes. */
const adjustedRate = (events: number, runs: number): number => (events + 1) / (runs + 2);

/**
 * The Cochran–Mantel–Haenszel risk difference: `Δ = Σ w_b (p_v,b − p_c,b) / Σ w_b` with `w_b = n_c n_v / (n_c + n_v)` over the
 * hours that have runs on both sides, and its Wald variance
 *
 * `Var(Δ) = Σ w_b² (p̃_v,b (1 − p̃_v,b) / n_v,b + p̃_c,b (1 − p̃_c,b) / n_c,b) / (Σ w_b)²`
 *
 * on the Agresti–Caffo adjusted rates `p̃ = (x + 1) / (n + 2)` (one event and one non-event added to each side of each hour;
 * `Δ` itself keeps the plain rates `x / n`). Conservative: a family-wise error of 3.8 % measured where 5 % was asked.
 */
export function stratifiedDifference(strata: readonly Stratum[]): StratifiedDifference {
  const used = strata.filter((hour) => hour.controlRuns > 0 && hour.variantRuns > 0);
  let weight = 0;
  let weighted = 0;
  let variance = 0;
  let control = 0;
  let variant = 0;
  for (const hour of used) {
    const w = (hour.controlRuns * hour.variantRuns) / (hour.controlRuns + hour.variantRuns);
    const pc = adjustedRate(hour.controlEvents, hour.controlRuns);
    const pv = adjustedRate(hour.variantEvents, hour.variantRuns);
    weight += w;
    weighted += w * (hour.variantEvents / hour.variantRuns - hour.controlEvents / hour.controlRuns);
    variance += w * w * ((pv * (1 - pv)) / hour.variantRuns + (pc * (1 - pc)) / hour.controlRuns);
    control += hour.controlRuns;
    variant += hour.variantRuns;
  }
  return {
    difference: used.length === 0 ? 0 : weighted / weight,
    variance: used.length === 0 ? Number.POSITIVE_INFINITY : variance / (weight * weight),
    weight,
    strata: used.length,
    runs: { control, variant },
  };
}

/** The difference of the pooled rates — what a day's totals say; kept to show what the stratified one corrects. */
export function pooledDifference(strata: readonly Stratum[]): number {
  const sum = (pick: (hour: Stratum) => number): number =>
    strata.reduce((total, hour) => total + pick(hour), 0);
  return (
    sum((hour) => hour.variantEvents) / sum((hour) => hour.variantRuns) -
    sum((hour) => hour.controlEvents) / sum((hour) => hour.controlRuns)
  );
}

/** The two-sided interval of `result` at the confidence `level` (`0.95`): `Δ ± z · sd`. */
export function intervalOf(
  result: StratifiedDifference,
  level: number,
): readonly [low: number, high: number] {
  if (!Number.isFinite(result.variance))
    return [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  const half = normalQuantile(1 - (1 - level) / 2) * Math.sqrt(result.variance);
  return [result.difference - half, result.difference + half];
}

/** Which side of "no difference" a p-value tests: `greater` — the variant's rate is higher than control's. */
export type Tail = "two-sided" | "greater" | "less";

/** The p-value of `difference = 0` for `tail`, from `z = Δ / sd`; `1` when there is no variance to judge by. */
export function pValueOf(result: StratifiedDifference, tail: Tail): number {
  if (!Number.isFinite(result.variance)) return 1;
  const z = result.difference / Math.sqrt(result.variance);
  if (tail === "greater") return 1 - normalCdf(z);
  if (tail === "less") return normalCdf(z);
  return 2 * (1 - normalCdf(Math.abs(z)));
}
