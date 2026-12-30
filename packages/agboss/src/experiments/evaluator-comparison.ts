import type { ResolvedGuardrails } from "./defaults.js";
import { evidenceOver, lowerBoundOf } from "./evidence.js";
import { addedBins, isP95Known, KNOWN_TO_MS, p95DurationMs, runsOver } from "./histogram.js";
import {
  countsOf,
  periodOf,
  strataOf,
  totalOf,
  type Arms,
  type ObservedHour,
} from "./observation.js";
import { matchedRunsOf, stratifiedDifference, type Stratum } from "./statistics.js";
import { reasonOf, type VerdictReason } from "./verdict.js";
import { hours } from "../units/index.js";

/**
 * The comparisons of a variant with control (#1665, ADR-0048), each always valid (`evidence.ts`). The error a whole experiment may
 * make is split over them and over its variants: `SHARE` of it for each test, divided by the number of variants (Bonferroni). It
 * holds for the variants an experiment begins with; `evaluateVariants` says what one added later adds.
 */

/** What part of the family-wise error each test may use: they add up to 1. */
export const SHARE = {
  /** Errors: worse than control, over the limit, a gross failure — one nested test, one share. */
  error: 0.3,
  spin: 0.1,
  guardrail_block: 0.1,
  stalled_pause: 0.1,
  execution_p95: 0.1,
  /** Failing on its own account, control or not. */
  absolute_failure: 0.1,
  /** Not worse than control by the margin: what a promotion needs. */
  nonInferiority: 0.2,
} as const;

const percent = (rate: number): string => `${(100 * rate).toFixed(1)} %`;

/** What the variant's excess is, and what of it is certain at `alpha`. */
const seen = (strata: readonly Stratum[], alpha: number): string =>
  `${percent(stratifiedDifference(strata))} above control's, at least ${percent(lowerBoundOf(strata, alpha))} beyond chance`;

/**
 * The error rate: `worse` than control at all, over `maxErrorRateDelta` (`error`), over `grossErrorRateDelta` (`gross_error`). The
 * limits are tested upwards and the first that stands ends it, so the three share one error: a variant no worse than control is
 * reported wrongly only when the first test is wrong.
 */
export function errorReasons(
  arms: Arms,
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] {
  const strata = strataOf(arms.control, arms.variant, countsOf.failed);
  const limits = [
    ["worse", 0],
    ["error", guardrails.maxErrorRateDelta],
    ["gross_error", guardrails.grossErrorRateDelta],
  ] as const;
  const found: VerdictReason[] = [];
  for (const [code, limit] of [...limits].sort(([, a], [, b]) => a - b)) {
    if (evidenceOver(strata, limit) < 1 / alpha) break;
    found.push(reasonOf(code, `its error rate is ${seen(strata, alpha)}, over ${percent(limit)}`));
  }
  return found;
}

/** The rate `code` when it is over `limit` beyond chance. */
const overLimit = (
  code: VerdictReason["code"],
  strata: readonly Stratum[],
  limit: number,
  alpha: number,
): VerdictReason[] =>
  evidenceOver(strata, limit) < 1 / alpha
    ? []
    : [reasonOf(code, `its ${code} rate is ${seen(strata, alpha)}, over ${percent(limit)}`)];

/** The other counters and the limit each has over control. */
const RATES = [
  ["spin", countsOf.spin, "maxSpinRateDelta"],
  ["guardrail_block", countsOf.guardrailBlocked, "maxGuardrailBlockDelta"],
] as const;

/** The spin and guardrail-block rates over their limits. `alphaOf` is the error a share of the family has. */
export function rateReasons(
  arms: Arms,
  guardrails: ResolvedGuardrails,
  alphaOf: (share: number) => number,
): VerdictReason[] {
  return RATES.flatMap(([code, count, limit]) =>
    overLimit(
      code,
      strataOf(arms.control, arms.variant, count),
      guardrails[limit],
      alphaOf(SHARE[code]),
    ),
  );
}

/**
 * The stalled pauses over `maxStalledPauseDelta`: of the runs that came to a rest in an hour — asked a pause, or ended with none
 * asked — how many were left waiting too long. Both are of the hour of the asking, so a change of weights since moves neither
 * against the other, and a variant whose every run hangs, of which no run ever ends, has runs here. It takes `guardrailMinRuns` of
 * them in hours control had some too. `arms` holds only the hours whose pauses are old enough to have stalled.
 */
export function stalledReasons(
  arms: Arms,
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] {
  const strata = strataOf(arms.control, arms.variant, countsOf.stalledPause, countsOf.pauseCohort);
  return matchedRunsOf(strata) < guardrails.guardrailMinRuns
    ? []
    : overLimit("stalled_pause", strata, guardrails.maxStalledPauseDelta, alpha);
}

/** A twentieth of the runs is above the p95: a variant with more than that above the limit, beyond control's own share, is slower. */
const TAIL = 0.05;

/**
 * The execution p95 as a rate: how many of each hour's runs took `factor` times control's p95 of the hours BEFORE it. A variant
 * whose p95 is within the factor has at most a twentieth of its runs there. An hour with no control before it says nothing.
 */
export function latencyStrata(arms: Arms, factor: number): Stratum[] {
  const strata: Stratum[] = [];
  const controlIn = new Map(arms.control.map((hour) => [periodOf(hour), hour]));
  let before = addedBins([]);
  let next = 0;
  for (const hour of arms.variant) {
    for (
      let older = arms.control[next];
      older !== undefined && older.bucketStartMs < hour.bucketStartMs;
      older = arms.control[next]
    ) {
      before = addedBins([before, older.durationBuckets]);
      next += 1;
    }
    const limit = factor * p95DurationMs(before);
    const now = controlIn.get(periodOf(hour));
    if (limit === 0 || now === undefined) continue;
    strata.push({
      controlRuns: runsOver(now.durationBuckets, 0),
      controlEvents: runsOver(now.durationBuckets, limit),
      variantRuns: runsOver(hour.durationBuckets, 0),
      variantEvents: runsOver(hour.durationBuckets, limit),
    });
  }
  return strata;
}

/** The execution p95 over `maxP95ExecutionLatencyFactor` times control's. */
export function latencyReasons(
  arms: Arms,
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] {
  const factor = guardrails.maxP95ExecutionLatencyFactor;
  const strata = latencyStrata(arms, factor);
  return evidenceOver(strata, TAIL) < 1 / alpha
    ? []
    : [
        reasonOf(
          "execution_p95",
          `its execution p95 is over ${String(factor)} times control's: the share of its runs that slow is ${seen(strata, alpha)}`,
        ),
      ];
}

const binsOf = (observed: readonly ObservedHour[]): number[] =>
  addedBins(observed.map((hour) => hour.durationBuckets));

/** A p95 beyond the last edge of the histogram, or of runs whose times nobody recorded: `execution_p95` cannot see it, so nothing is promoted on it. */
export function unknownLatency(arms: Arms): VerdictReason[] {
  const isUnknown = (observed: readonly ObservedHour[]): boolean =>
    !isP95Known(binsOf(observed), totalOf(observed, countsOf.runs));
  const whose = [
    ...(isUnknown(arms.variant) ? ["its"] : []),
    ...(isUnknown(arms.control) ? ["control's"] : []),
  ];
  return whose.map((one) =>
    reasonOf(
      "latency-unknown",
      `${one} execution p95 is not known (over ${String(KNOWN_TO_MS / hours(1))} hours, or no times are recorded): nothing to compare`,
    ),
  );
}

/** The latency condition of the objective. */
export function latencyProblems(arms: Arms, factor: number): VerdictReason[] {
  const p95Of = (observed: readonly ObservedHour[]): number => p95DurationMs(binsOf(observed));
  return p95Of(arms.variant) > factor * p95Of(arms.control)
    ? [reasonOf("latency", `its execution p95 is over ${String(factor)} times control's`)]
    : [];
}

/**
 * Whether the variant is shown to fail at most `margin` more often than control: the evidence against
 * `rate(control) − rate(variant) <= −margin`, the same test with the two sides changed over.
 */
export function isNonInferior(arms: Arms, margin: number, alpha: number): boolean {
  const strata = strataOf(arms.control, arms.variant, countsOf.failed).map((hour) => ({
    controlRuns: hour.variantRuns,
    controlEvents: hour.variantEvents,
    variantRuns: hour.controlRuns,
    variantEvents: hour.controlEvents,
  }));
  return evidenceOver(strata, -margin) >= 1 / alpha;
}
