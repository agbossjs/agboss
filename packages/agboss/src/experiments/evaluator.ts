import {
  criteriaOf,
  FAMILY_ALPHA,
  guardrailsOf,
  MAX_DURATION_DEFAULT,
  type ResolvedCriteria,
  type ResolvedGuardrails,
} from "./defaults.js";
import {
  errorReasons,
  isNonInferior,
  latencyProblems,
  latencyReasons,
  rateReasons,
  SHARE,
  unknownLatency,
} from "./evaluator-comparison.js";
import {
  absoluteReasons,
  countedReasons,
  unknownHolds,
  type VariantObservation,
} from "./evaluator-guardrails.js";
import {
  countsOf,
  finalHoursOf,
  missingRunsOf,
  strataOf,
  totalOf,
  worstCaseOf,
  type Arms,
  type ObservedHour,
} from "./observation.js";
import { matchedRunsOf } from "./statistics.js";
import type { ExperimentCriteria, ExperimentGuardrails } from "./types.js";
import { reasonOf, type VariantVerdict, type VerdictReason } from "./verdict.js";
import { ms, type Milliseconds } from "../units/index.js";

export type { VariantObservation } from "./evaluator-guardrails.js";
export type { VariantVerdict, VerdictCode, VerdictReason } from "./verdict.js";

/** What the evaluator reads of an experiment at one moment. */
export interface EvaluationInput {
  readonly nowMs: number;
  /** When the experiment began: its observation window runs from here. */
  readonly startedAtMs: number;
  readonly guardrails: ExperimentGuardrails;
  readonly criteria: ExperimentCriteria;
  readonly control: readonly ObservedHour[];
  /** The variants still running, by id. */
  readonly variants: Readonly<Record<string, VariantObservation>>;
  /**
   * How many variants the experiment has ever had, the ended ones too: the error is split over all of them, so a variant that
   * ends does not loosen the test of the others. Default: as many as `variants`.
   */
  readonly variantCount?: number | undefined;
  /** How long after its end an hour may still get a run (`Maturity.settling`); default none. */
  readonly settling?: Milliseconds | undefined;
  /** The error of the whole experiment, over every variant, test and look; default 5 %. */
  readonly alpha?: number | undefined;
}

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
function collectingOf(
  input: EvaluationInput,
  criteria: ResolvedCriteria,
  matched: number,
): VerdictReason[] {
  const reasons: VerdictReason[] = [];
  if (matched < criteria.minRunsPerVariant)
    reasons.push(
      reasonOf(
        "collecting-runs",
        `${String(matched)} of ${String(criteria.minRunsPerVariant)} runs in hours control ran too`,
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

/** What of the comparison with control rolls the variant back. */
const comparedReasons = (
  arms: Arms,
  guardrails: ResolvedGuardrails,
  alphaOf: (share: number) => number,
): VerdictReason[] => [
  ...errorReasons(arms, guardrails, alphaOf(SHARE.error)),
  ...rateReasons(arms, guardrails, alphaOf),
  ...latencyReasons(arms, guardrails, alphaOf(SHARE.execution_p95)),
];

/** Why a variant not shown as good as control is not promoted. */
const inferiorReasons = (criteria: ResolvedCriteria, missingRuns: number): VerdictReason[] => [
  reasonOf(
    "not-non-inferior",
    `not shown within ${(100 * criteria.nonInferiorityMargin).toFixed(1)} points of control's error rate`,
  ),
  ...missingReasons(missingRuns),
];

/** The verdict of one variant; `alphaOf` is the error a share of the family has for it. */
function verdictOf(
  input: EvaluationInput,
  observed: VariantObservation,
  alphaOf: (share: number) => number,
): VariantVerdict {
  const criteria = criteriaOf(input.criteria);
  const guardrails = guardrailsOf(input.guardrails);
  const arms = finalHoursOf(
    { control: input.control, variant: observed.hours },
    { nowMs: input.nowMs, lag: criteria.maturityLag, settling: input.settling ?? ms(0) },
  );
  const matched = matchedRunsOf(strataOf(arms.control, arms.variant, countsOf.failed));
  const isComparable = matched >= guardrails.guardrailMinRuns;
  const against = [
    ...countedReasons(observed, guardrails),
    ...absoluteReasons(observed.hours, guardrails, alphaOf(SHARE.absolute_failure)),
    ...(isComparable ? comparedReasons(arms, guardrails, alphaOf) : []),
  ];
  const missingRuns = totalOf(arms.variant, missingRunsOf);
  if (against.length > 0) return { kind: "rollback", reasons: against, missingRuns };
  const runs = totalOf(arms.variant, countsOf.runs);
  if (!isComparable && runs >= guardrails.guardrailMinRuns)
    return {
      ...{ kind: "no-control-data", missingRuns },
      reasons: [
        reasonOf(
          "no-control-runs",
          `${String(matched)} of its ${String(runs)} runs are in an hour control ran too: there is nothing to judge it by`,
        ),
      ],
    };
  const collecting = collectingOf(input, criteria, matched);
  if (collecting.length > 0) return { kind: "collecting", reasons: collecting, missingRuns };
  const compared = isNonInferior(
    worstCaseOf(arms),
    criteria.nonInferiorityMargin,
    alphaOf(SHARE.nonInferiority),
  )
    ? objectiveProblems(arms, criteria, guardrails)
    : inferiorReasons(criteria, missingRuns);
  const problems = [...unknownHolds(observed), ...compared];
  return {
    kind: problems.length === 0 ? "promote" : "inconclusive",
    reasons: problems,
    missingRuns,
  };
}

/**
 * The verdict of each variant against control (#1665 AC4, AC5). Held runs are counted and roll back at once; a spend cap is the
 * ledger's (`spend-watch.ts`); every rate is a test that may be looked at as often as one likes (`evidence.ts`), all of them together wrong in at most `alpha` of the
 * experiments: worse than control or over a guardrail is `rollback`, on `guardrailMinRuns` runs in hours control ran too; runs with
 * no control beside them are `no-control-data`; too few runs or too short a window is `collecting`; within the margin — and, by the
 * objective, no dearer and no slower, its p95 known — is `promote`; else `inconclusive`. A run that ended and that no rollup counts is unknown: it rolls
 * nothing back, and for a promotion it is the worst it can be (`worstCaseOf`).
 */
export function evaluateVariants(input: EvaluationInput): Record<string, VariantVerdict> {
  const running = Object.entries(input.variants);
  const family = Math.max(input.variantCount ?? 0, running.length);
  const alphaOf = (share: number): number => (share * (input.alpha ?? FAMILY_ALPHA)) / family;
  return Object.fromEntries(
    running.map(([id, observed]) => [id, verdictOf(input, observed, alphaOf)]),
  );
}

/** Whether an experiment ran past its `maxDuration` (14 days by default): flagged, never ended by it. */
export const isStale = (
  experiment: { readonly createdAt: Date; readonly maxDuration?: Milliseconds | undefined },
  nowMs: number,
): boolean =>
  nowMs - experiment.createdAt.getTime() > (experiment.maxDuration ?? MAX_DURATION_DEFAULT);
