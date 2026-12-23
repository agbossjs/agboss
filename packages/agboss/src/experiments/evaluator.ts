import { spentAlpha } from "./alpha-spending.js";
import {
  criteriaOf,
  FAMILY_ALPHA,
  guardrailsOf,
  MAX_DURATION_DEFAULT,
  type ResolvedCriteria,
} from "./defaults.js";
import { breachesOf, type VariantObservation, type VerdictReason } from "./evaluator-guardrails.js";
import { adjustedByHolm } from "./holm.js";
import { countsOf, p95DurationMs, rateOf, strataOf, type ObservedHour } from "./observation.js";
import { normalCdf } from "./normal.js";
import { pValueOf, stratifiedDifference } from "./statistics.js";
import type { ExperimentCriteria, ExperimentGuardrails, PromotionVerdictKind } from "./types.js";
import type { Milliseconds } from "../units/index.js";

export type { VariantObservation, VerdictCode, VerdictReason } from "./evaluator-guardrails.js";

/** What the evaluator reads of an experiment at one moment. */
export interface EvaluationInput {
  readonly nowMs: number;
  /** When the experiment began: its observation window runs from here. */
  readonly startedAtMs: number;
  readonly guardrails: ExperimentGuardrails;
  readonly criteria: ExperimentCriteria;
  readonly control: readonly ObservedHour[];
  /** The variants still running, by id: Holm's family. */
  readonly variants: Readonly<Record<string, VariantObservation>>;
  /** The family-wise error; default 5 %. */
  readonly alpha?: number | undefined;
}

export interface VariantVerdict {
  readonly kind: PromotionVerdictKind;
  readonly reasons: readonly VerdictReason[];
}

/** The hours of a variant a promotion counts: a cohort younger than `maturityLag` that still has open pauses is left out. */
const matureHours = (
  hours: readonly ObservedHour[],
  nowMs: number,
  lag: Milliseconds,
): ObservedHour[] =>
  hours.filter((hour) => !(nowMs - hour.bucketStartMs < lag && hour.openPausedRuns > 0));

const runsOf = (hours: readonly ObservedHour[]): number =>
  hours.reduce((total, hour) => total + hour.totalRuns, 0);

/** What each variant that crosses no guardrail looks like against control, on the error rate, by hour. */
interface Standing {
  readonly mature: ObservedHour[];
  readonly difference: ReturnType<typeof stratifiedDifference>;
  /** How far the planned information is in: mature runs over `minRunsPerVariant`, at most 1. */
  readonly fraction: number;
}

/** The p-values of one hypothesis of Holm's family, by variant. */
const pValuesOf = (
  standings: Readonly<Record<string, Standing>>,
  pOf: (standing: Standing) => number,
): Record<string, number> =>
  Object.fromEntries(Object.entries(standings).map(([id, standing]) => [id, pOf(standing)]));

/** The latency and cost conditions of the objective, for a variant that is not inferior on errors. */
function objectiveProblems(
  input: EvaluationInput,
  criteria: ResolvedCriteria,
  variant: readonly ObservedHour[],
): VerdictReason[] {
  const problems: VerdictReason[] = [];
  const costOf = (hours: readonly ObservedHour[]): number =>
    rateOf(hours, (hour) => hour.totalSpendMicros);
  const cost = costOf(input.control) === 0 ? 0 : costOf(variant) / costOf(input.control) - 1;
  const allowed = criteria.objective === "cost" ? 0 : criteria.maxCostIncreaseRatio;
  if (criteria.objective !== "quality" && cost > allowed)
    problems.push({
      code: "cost",
      message: `a run costs ${String(cost)} more than control's, at most ${String(allowed)} allowed`,
    });
  const controlP95 = p95DurationMs(input.control);
  const factor =
    criteria.objective === "latency"
      ? 1
      : guardrailsOf(input.guardrails).maxP95ExecutionLatencyFactor;
  if (
    criteria.objective !== "quality" &&
    controlP95 > 0 &&
    p95DurationMs(variant) / controlP95 > factor
  )
    problems.push({
      code: "latency",
      message: `execution p95 is over ${String(factor)} times control's`,
    });
  return problems;
}

/** The standings of the variants that cross no guardrail, and the verdicts of the ones that do. */
function standingsOf(
  input: EvaluationInput,
  criteria: ResolvedCriteria,
): { standings: Record<string, Standing>; verdicts: Record<string, VariantVerdict> } {
  const guardrails = guardrailsOf(input.guardrails);
  const standings: Record<string, Standing> = {};
  const verdicts: Record<string, VariantVerdict> = {};
  for (const [id, variant] of Object.entries(input.variants)) {
    const breaches = breachesOf(input.control, variant, guardrails);
    if (breaches.length > 0) {
      verdicts[id] = { kind: "rollback", reasons: breaches };
      continue;
    }
    const mature = matureHours(variant.hours, input.nowMs, criteria.maturityLag);
    standings[id] = {
      mature,
      difference: stratifiedDifference(strataOf(input.control, mature, countsOf.failed)),
      fraction: Math.min(1, runsOf(mature) / criteria.minRunsPerVariant),
    };
  }
  return { standings, verdicts };
}

/** What a variant that is neither rolled back nor promoted still waits for: its runs and its window. */
function collectingOf(
  input: EvaluationInput,
  criteria: ResolvedCriteria,
  mature: readonly ObservedHour[],
): VerdictReason[] {
  const reasons: VerdictReason[] = [];
  if (runsOf(mature) < criteria.minRunsPerVariant)
    reasons.push({
      code: "collecting-runs",
      message: `${String(runsOf(mature))} of ${String(criteria.minRunsPerVariant)} runs`,
    });
  if (input.nowMs - input.startedAtMs < criteria.minObservationWindow)
    reasons.push({ code: "collecting-window", message: "the observation window has not passed" });
  return reasons;
}

/**
 * The verdict of each variant against control (#1665 AC4, AC5). A guardrail crossed rolls that variant back alone. Of the rest, each
 * is compared with control hour by hour on its error rate — Holm's step-down across the variants, the error each look may spend
 * from O'Brien–Fleming spending over the runs gathered so far: significantly worse (with `guardrailMinRuns` runs) is `rollback`;
 * too few runs or too short a window is `collecting`; non-inferior within the margin (and, by the objective, no dearer and no
 * slower) is `promote`; else `inconclusive`.
 */
export function evaluateVariants(input: EvaluationInput): Record<string, VariantVerdict> {
  const criteria = criteriaOf(input.criteria);
  const { standings, verdicts } = standingsOf(input, criteria);
  const margin = criteria.nonInferiorityMargin;
  const worse = adjustedByHolm(
    pValuesOf(standings, ({ difference }) =>
      difference.difference > 0 ? pValueOf(difference, "two-sided") : 1,
    ),
  );
  const nonInferior = adjustedByHolm(
    pValuesOf(standings, ({ difference }) =>
      Number.isFinite(difference.variance)
        ? normalCdf((difference.difference - margin) / Math.sqrt(difference.variance))
        : 1,
    ),
  );
  for (const [id, standing] of Object.entries(standings)) {
    const spent = spentAlpha("obrien-fleming", input.alpha ?? FAMILY_ALPHA, standing.fraction);
    verdicts[id] = verdictOf(input, criteria, standing, {
      isWorse: (worse[id] ?? 1) <= spent,
      isNonInferior: (nonInferior[id] ?? 1) <= spent,
      spent,
    });
  }
  return verdicts;
}

/** What Holm's step-down and the spent error say of one variant. */
interface Findings {
  readonly isWorse: boolean;
  readonly isNonInferior: boolean;
  readonly spent: number;
}

/** The verdict of a variant that crosses no guardrail. */
function verdictOf(
  input: EvaluationInput,
  criteria: ResolvedCriteria,
  standing: Standing,
  findings: Findings,
): VariantVerdict {
  const isEnough = runsOf(standing.mature) >= guardrailsOf(input.guardrails).guardrailMinRuns;
  if (isEnough && findings.spent > 0 && findings.isWorse)
    return {
      kind: "rollback",
      reasons: [
        { code: "worse", message: "its error rate is significantly higher than control's" },
      ],
    };
  const collecting = collectingOf(input, criteria, standing.mature);
  if (collecting.length > 0) return { kind: "collecting", reasons: collecting };
  const reasons: readonly VerdictReason[] = findings.isNonInferior
    ? objectiveProblems(input, criteria, standing.mature)
    : [
        {
          code: "not-non-inferior",
          message: `not shown within ${String(criteria.nonInferiorityMargin)} of control's error rate`,
        },
      ];
  return reasons.length === 0 ? { kind: "promote", reasons } : { kind: "inconclusive", reasons };
}

/** Whether an experiment ran past its `maxDuration` (14 days by default): flagged, never ended by it. */
export const isStale = (
  experiment: { readonly createdAt: Date; readonly maxDuration?: Milliseconds | undefined },
  nowMs: number,
): boolean =>
  nowMs - experiment.createdAt.getTime() > (experiment.maxDuration ?? MAX_DURATION_DEFAULT);
