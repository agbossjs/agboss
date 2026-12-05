import { ALL_COHORT, INVARIANT_COHORT } from "../suite/cohorts.js";
import { CaseComparison, type EvalCaseComparison } from "./comparison.js";
import type { EvalCaseMetrics } from "./case-metrics.js";
import type { EvalCaseReport, EvalRunReport } from "./report.js";

/**
 * What a run is held to beyond its cases (#864): the pass rate of each cohort — `slices` — and the Pareto
 * budgets of cost, tokens, latency and retries. Both are read over the cases the run and its baseline
 * share — the same name, the same `caseHash`: a case that is new, removed or changed says nothing of either.
 */

/** One cohort's pass rate (cases whose pass^k holds, of those whose pass^k is known) on both sides. */
export interface EvalSliceComparison {
  /** `<dimension>:<value>`, or `*` for the whole suite. */
  readonly cohort: string;
  /** The cases of the cohort both runs have and know. */
  readonly cases: number;
  readonly baselineRate: number;
  readonly candidateRate: number;
  /** How far the rate may fall: 0 for an invariant, else the suite's `sliceTolerance`. */
  readonly tolerance: number;
  readonly isRegressed: boolean;
}

/** What a Pareto budget measures. */
export enum EvalParetoMetric {
  Cost = "cost",
  Tokens = "tokens",
  Latency = "latency",
  RetryRate = "retry-rate",
}

/** A budget the run went over. */
export interface EvalParetoBreach {
  readonly metric: EvalParetoMetric;
  /** The baseline's value over the common cases (the retry rate has none: its cap is absolute). */
  readonly baseline?: number;
  readonly candidate: number;
  /** The most the budget allows: a share more than the baseline, or for the retry rate a rate. */
  readonly limit: number;
}

/** The slices and Pareto breaches of a run against its baseline. */
export interface EvalGateComparison {
  readonly slices: readonly EvalSliceComparison[];
  readonly pareto: readonly EvalParetoBreach[];
}

const EPSILON = 1e-9;

const sameCase = (found: EvalCaseComparison): boolean =>
  found.baseline !== undefined &&
  found.candidate !== undefined &&
  found.comparison !== CaseComparison.Changed;

/** The pass rate of the known pass^k among cases; none when none is known. */
function rateOf(cases: readonly EvalCaseReport[]): number | undefined {
  const known = cases.filter((found) => found.passHatK !== "unknown");
  if (known.length === 0) return undefined;
  return known.filter((found) => found.passHatK === true).length / known.length;
}

const toleranceOf = (cohort: string, suiteTolerance: number): number =>
  cohort === INVARIANT_COHORT ? 0 : suiteTolerance;

/** The cohorts a candidate case is in; a case a report kept no cohorts for is in the suite's alone. */
const cohortsOfCase = (found: EvalCaseReport): readonly string[] => found.cohorts ?? [ALL_COHORT];

/** The pass rate of every cohort over the cases both runs have, the suite's tolerance applied. */
function slicesOf(
  pairs: readonly { readonly before: EvalCaseReport; readonly now: EvalCaseReport }[],
  suiteTolerance: number,
): readonly EvalSliceComparison[] {
  const cohorts = [...new Set(pairs.flatMap((pair) => cohortsOfCase(pair.now)))].sort();
  return cohorts.flatMap((cohort) => {
    const inCohort = pairs.filter((pair) => cohortsOfCase(pair.now).includes(cohort));
    const known = inCohort.filter(
      (pair) => pair.before.passHatK !== "unknown" && pair.now.passHatK !== "unknown",
    );
    const baselineRate = rateOf(known.map((pair) => pair.before));
    const candidateRate = rateOf(known.map((pair) => pair.now));
    if (baselineRate === undefined || candidateRate === undefined) return [];
    const tolerance = toleranceOf(cohort, suiteTolerance);
    return [
      {
        cohort,
        cases: known.length,
        baselineRate,
        candidateRate,
        tolerance,
        isRegressed: baselineRate - candidateRate > tolerance + EPSILON,
      },
    ];
  });
}

type Means = Readonly<Record<"usd" | "tokens" | "latencyMs", number>> & {
  readonly retried: number;
  readonly runs: number;
};

/**
 * The cost, tokens and latency of cases as the mean of one executed run, and the runs retried and executed: a case's mean
 * counts once per run it executed, and the sum is divided by those runs, so a stability run (k = 3) and a fast-gate baseline
 * (k = 1) of the same code compare equal (#1464, #866, decision 137). Nothing executed has no mean: 0.
 */
function meansOf(
  pairs: readonly { readonly found: EvalCaseReport; readonly metrics: EvalCaseMetrics }[],
): Means {
  const total = { usd: 0, tokens: 0, latencyMs: 0, retried: 0, runs: 0 };
  for (const { found, metrics } of pairs) {
    total.usd += metrics.usd * found.executed;
    total.tokens += metrics.tokens * found.executed;
    total.latencyMs += (metrics.latencyMs ?? 0) * found.executed;
    total.retried += metrics.retryRate * found.executed;
    total.runs += found.executed;
  }
  if (total.runs === 0) return total;
  return {
    usd: total.usd / total.runs,
    tokens: total.tokens / total.runs,
    latencyMs: total.latencyMs / total.runs,
    retried: total.retried,
    runs: total.runs,
  };
}

const withMetrics = (found: EvalCaseReport) =>
  found.metrics === undefined || found.executed === 0 ? [] : [{ found, metrics: found.metrics }];

/** The pairs both sides executed with metrics: a case one side did not execute moves neither mean (#864). */
const executedOnBoth = (
  pairs: readonly { readonly before: EvalCaseReport; readonly now: EvalCaseReport }[],
) =>
  pairs.filter((pair) => withMetrics(pair.before).length > 0 && withMetrics(pair.now).length > 0);

/** A relative budget: the candidate may cost, take or spend this share more than the baseline. */
function overshootOf(
  metric: EvalParetoMetric,
  values: { readonly before: number; readonly now: number },
  limit: number | undefined,
): readonly EvalParetoBreach[] {
  // a baseline of nothing (a $0 run) has no share to be over
  if (limit === undefined || values.before <= 0) return [];
  const delta = (values.now - values.before) / values.before;
  return delta > limit + EPSILON
    ? [{ metric, baseline: values.before, candidate: values.now, limit }]
    : [];
}

/** The budgets of the suite's `pareto` the candidate is over, against the baseline's own numbers. */
function paretoOf(
  pairs: readonly { readonly before: EvalCaseReport; readonly now: EvalCaseReport }[],
  budget: NonNullable<EvalRunReport["policy"]>["pareto"],
): readonly EvalParetoBreach[] {
  if (budget === undefined) return [];
  const common = executedOnBoth(pairs);
  const before = meansOf(common.flatMap((pair) => withMetrics(pair.before)));
  const now = meansOf(common.flatMap((pair) => withMetrics(pair.now)));
  const retryRate = now.runs === 0 ? 0 : now.retried / now.runs;
  return [
    ...overshootOf(
      EvalParetoMetric.Cost,
      { before: before.usd, now: now.usd },
      budget.maxCostDelta,
    ),
    ...overshootOf(
      EvalParetoMetric.Tokens,
      { before: before.tokens, now: now.tokens },
      budget.maxTokenDelta,
    ),
    ...overshootOf(
      EvalParetoMetric.Latency,
      { before: before.latencyMs, now: now.latencyMs },
      budget.maxLatencyDelta,
    ),
    ...(budget.maxRetryRate !== undefined && retryRate > budget.maxRetryRate + EPSILON
      ? [
          {
            metric: EvalParetoMetric.RetryRate,
            candidate: retryRate,
            limit: budget.maxRetryRate,
          },
        ]
      : []),
  ];
}

/** The slices and the Pareto breaches of a run against its baseline, over the cases they share. */
export function compareGates(
  baseline: EvalRunReport,
  candidate: EvalRunReport,
  cases: readonly EvalCaseComparison[],
): EvalGateComparison {
  const before = new Map(baseline.cases.map((found) => [found.name, found]));
  const now = new Map(candidate.cases.map((found) => [found.name, found]));
  const pairs = cases.filter(sameCase).flatMap((found) => {
    const b = before.get(found.name);
    const n = now.get(found.name);
    return b === undefined || n === undefined ? [] : [{ before: b, now: n }];
  });
  return {
    slices: slicesOf(pairs, candidate.policy?.sliceTolerance ?? 0),
    pareto: paretoOf(pairs, candidate.policy?.pareto),
  };
}
