import type { ResolvedCriteria, ResolvedGuardrails } from "./defaults.js";
import type { EvaluationInput } from "./evaluator.js";
import { isNonInferior, latencyProblems, unknownLatency } from "./evaluator-comparison.js";
import {
  countsOf,
  missingRunsOf,
  totalOf,
  worstCaseOf,
  type Arms,
  type ObservedHour,
} from "./observation.js";
import { reasonOf, type VerdictReason } from "./verdict.js";

/** What a promotion asks of a variant (#1665, ADR-0048), all of it read from the hours at the weight the variant has. */

const costOf = (hours: readonly ObservedHour[]): number =>
  totalOf(hours, countsOf.spend) / totalOf(hours, countsOf.runs);

/**
 * The cost condition of the objective. A cost of 0 is a cost nobody recorded, never a cheap run: with either side's unknown nothing
 * is promoted on it (an experiment whose runs really are free says `objective: "quality"`).
 */
function costProblems(arms: Arms, allowed: number): VerdictReason[] {
  const [control, variant] = [costOf(arms.control), costOf(arms.variant)];
  if (!(control > 0 && variant > 0))
    return [
      reasonOf(
        "cost-unknown",
        `no cost is recorded for ${control > 0 ? "its" : "control's"} runs: nothing to compare`,
      ),
    ];
  const increase = variant / control - 1;
  return increase > allowed
    ? [
        reasonOf(
          "cost",
          `a run costs ${(100 * increase).toFixed(1)} % more than control's, at most ${(100 * allowed).toFixed(1)} % allowed`,
        ),
      ]
    : [];
}

/** What keeps a variant that is not inferior on errors from being promoted: a latency nobody knows, whatever the objective, and what that asks for. */
function objectiveProblems(
  arms: Arms,
  criteria: ResolvedCriteria,
  guardrails: ResolvedGuardrails,
): VerdictReason[] {
  const unknown = unknownLatency(arms);
  if (criteria.objective === "quality") return unknown;
  return [
    ...unknown,
    ...costProblems(arms, criteria.objective === "cost" ? 0 : criteria.maxCostIncreaseRatio),
    ...latencyProblems(
      arms,
      criteria.objective === "latency" ? 1 : guardrails.maxP95ExecutionLatencyFactor,
    ),
  ];
}

/** What a variant that is neither rolled back nor promoted still waits for: its runs beside control's and its window. */
export function collectingOf(
  input: Pick<EvaluationInput, "nowMs" | "startedAtMs">,
  criteria: ResolvedCriteria,
  matched: number,
): VerdictReason[] {
  const reasons: VerdictReason[] = [];
  if (matched < criteria.minRunsPerVariant)
    reasons.push(
      reasonOf(
        "collecting-runs",
        `${String(matched)} of ${String(criteria.minRunsPerVariant)} runs at the weight it has, in hours control ran too`,
      ),
    );
  if (input.nowMs - input.startedAtMs < criteria.minObservationWindow)
    reasons.push(reasonOf("collecting-window", "the observation window has not passed"));
  return reasons;
}

/** What keeps a variant from a promotion when runs of it are unknown. */
const missingReasons = (missing: number): VerdictReason[] =>
  missing === 0
    ? []
    : [
        reasonOf(
          "missing-rollups",
          `${String(missing)} of its runs ended and were counted by no rollup: each is taken for a failed one`,
        ),
      ];

/** Why a variant not shown as good as control is not promoted. */
const inferiorReasons = (criteria: ResolvedCriteria, missingRuns: number): VerdictReason[] => [
  reasonOf(
    "not-non-inferior",
    `not shown within ${(100 * criteria.nonInferiorityMargin).toFixed(1)} points of control's error rate`,
  ),
  ...missingReasons(missingRuns),
];

/** What keeps a variant with runs enough from a promotion: what it did at the weight it has. */
export function promotionProblems(
  arms: Arms,
  criteria: ResolvedCriteria,
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] {
  return isNonInferior(worstCaseOf(arms), criteria.nonInferiorityMargin, alpha)
    ? objectiveProblems(arms, criteria, guardrails)
    : inferiorReasons(criteria, totalOf(arms.variant, missingRunsOf));
}
