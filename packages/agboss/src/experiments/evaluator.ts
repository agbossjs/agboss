import {
  criteriaOf,
  FAMILY_ALPHA,
  guardrailsOf,
  MAX_DURATION_DEFAULT,
  type ResolvedGuardrails,
} from "./defaults.js";
import {
  errorReasons,
  latencyReasons,
  rateReasons,
  SHARE,
  stalledReasons,
} from "./evaluator-comparison.js";
import { collectingOf, promotionProblems } from "./evaluator-promotion.js";
import {
  absoluteReasons,
  countedReasons,
  unknownHolds,
  type VariantObservation,
} from "./evaluator-guardrails.js";
import {
  countsOf,
  finalHoursOf,
  hoursSince,
  missingRunsOf,
  strataOf,
  totalOf,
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
   * How many variants the experiment has had so far, the ended ones too: the error is split over all of them, so a variant that
   * ends does not loosen the test of the others. One that is added tightens them only from then on. Default: as many as `variants`.
   */
  readonly variantCount?: number | undefined;
  /** How long after its end an hour may still get a run (`Maturity.settling`); default none. */
  readonly settling?: Milliseconds | undefined;
  /** How long after it was asked a pause counts as stalled: the stalled pauses of an hour are compared that much later; default at once. */
  readonly stalledPauseAfter?: Milliseconds | undefined;
  /** The error of an experiment over every test and look of the variants it began with (`evaluateVariants` says what a later one adds); default 5 %. */
  readonly alpha?: number | undefined;
}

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

/** What rolls the variant back by its stalled pauses: read in the hours all of whose pauses are old enough to have stalled. */
const stalledOf = (
  input: EvaluationInput,
  observed: VariantObservation,
  guardrails: ResolvedGuardrails,
  alpha: number,
): VerdictReason[] =>
  stalledReasons(
    finalHoursOf(
      { control: input.control, variant: observed.hours },
      {
        nowMs: input.nowMs,
        lag: ms(0),
        settling: ms((input.settling ?? 0) + (input.stalledPauseAfter ?? 0)),
      },
    ),
    guardrails,
    alpha,
  );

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
  const matchedIn = ({ control, variant }: Arms): number =>
    matchedRunsOf(strataOf(control, variant, countsOf.failed));
  const matched = matchedIn(arms);
  const isComparable = matched >= guardrails.guardrailMinRuns;
  const against = [
    ...countedReasons(observed, guardrails),
    ...absoluteReasons(observed.hours, guardrails, alphaOf(SHARE.absolute_failure)),
    ...(isComparable ? comparedReasons(arms, guardrails, alphaOf) : []),
    ...stalledOf(input, observed, guardrails, alphaOf(SHARE.stalled_pause)),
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
  const atWeight = hoursSince(arms, observed.weightedAtMs ?? 0);
  const collecting = collectingOf(input, criteria, matchedIn(atWeight));
  if (collecting.length > 0) return { kind: "collecting", reasons: collecting, missingRuns };
  const problems = [
    ...unknownHolds(observed),
    ...promotionProblems(atWeight, criteria, guardrails, alphaOf(SHARE.nonInferiority)),
  ];
  return {
    kind: problems.length === 0 ? "promote" : "inconclusive",
    reasons: problems,
    missingRuns,
  };
}

/**
 * The verdict of each variant against control (#1665 AC4, AC5). Held runs are counted and roll back at once; a spend cap is the
 * ledger's (`spend-watch.ts`); every rate is a test that may be looked at as often as one likes (`evidence.ts`): worse than control
 * or over a guardrail is `rollback`, on `guardrailMinRuns` runs in hours control ran too, whatever weight the variant had; runs with
 * no control beside them are `no-control-data`. A promotion is weighed on the hours at the weight the variant has: too few runs or
 * too short a window is `collecting`; within the margin — and, by the objective, no dearer and no slower, its p95 known — is
 * `promote`; else `inconclusive`. A run that ended and that no rollup counts is unknown: it rolls
 * nothing back, and for a promotion it is the worst it can be (`worstCaseOf`).
 *
 * All the tests together are wrong in at most `alpha` of the experiments that keep the variants they began with, each at one weight.
 * A variant is tested at `alpha` over the number of variants there are at the look, so the `k`-th one, added later, adds at most
 * `alpha / k`, and what the others were tested at before is not taken back: `n` variants that grow to `m` one at a time are wrong
 * in at most `alpha · (1 + 1/(n+1) + … + 1/m)` of the experiments. Each new weight of a variant is one more test of its non-inferiority, at its share.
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
