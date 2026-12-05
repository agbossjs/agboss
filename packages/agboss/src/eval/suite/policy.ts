/**
 * What a suite says of its gate beyond its cases (#864, #1480): the cohorts it reports on (`slices`), how
 * far a cohort's pass rate may fall (`sliceTolerance`), the Pareto budgets a run must stay within, and the
 * noise a baseline may take on when it is saved without a signature (`ratchetNoiseFloor`). They are part of
 * the suite's policy: lowering one is a change of its protected surface (#1466).
 */

/**
 * Where a slice reads its value: `input.<field>` (the last turn's input), `tenant.<field>` or
 * `execution.<field>` — a dotted path of primitive fields of the case's own values.
 */
export type EvalSlicePath = `input.${string}` | `tenant.${string}` | `execution.${string}`;

/**
 * The Pareto budgets of a run against its baseline (#864): how much more it may cost, take, or retry.
 * Each is a share of the baseline over the cases both have — `0.2` is 20 % more; `maxRetryRate` is the
 * share of runs that needed a retry, an absolute cap. A budget gates the run (`eval.pareto-regressed`,
 * exit 5) and never moves the baseline: what is saved is what the ratchet allows.
 */
export interface EvalPareto {
  /** More cost per run. Needs `maxTokenDelta` beside it: an unpriced provider never moves the cost. */
  readonly maxCostDelta?: number;
  readonly maxTokenDelta?: number;
  readonly maxLatencyDelta?: number;
  /** The most runs that may need a retry (an answer or tool arguments that failed validation), from 0 to 1. */
  readonly maxRetryRate?: number;
}

/**
 * The noise a baseline saved without a signature may take on, against its last signed anchor, over the
 * cases the two share (#1453, decision 59): `0.03` is 3 %. Default `3 % / 3 % / 15 %`; `0` is none.
 */
export interface EvalRatchetNoiseFloor {
  readonly cost?: number;
  readonly tokens?: number;
  readonly latency?: number;
}

/** The noise floor when a suite says nothing: it absorbs the variance of a model without letting a baseline drift. */
export const DEFAULT_RATCHET_NOISE_FLOOR = Object.freeze({
  cost: 0.03,
  tokens: 0.03,
  latency: 0.15,
}) satisfies Required<EvalRatchetNoiseFloor>;

/** What a run records of its suite's policy, resolved: what a comparison with its baseline reads. */
export interface EvalRunPolicy {
  /** How far a cohort's pass rate may fall, from 0 to 1; 0 for the cohort `invariant:true`, whatever this says. */
  readonly sliceTolerance: number;
  /** `driftMinSamples` of the suite when it says one (#866); the classifier's default otherwise. */
  readonly driftMinSamples?: number;
  readonly pareto?: EvalPareto;
  readonly ratchetNoiseFloor: Required<EvalRatchetNoiseFloor>;
}

/** The policy of a suite as it runs: its own values over the defaults. */
export function runPolicyOf(suite: {
  readonly sliceTolerance?: number | undefined;
  readonly driftMinSamples?: number | undefined;
  readonly pareto?: EvalPareto | undefined;
  readonly ratchetNoiseFloor?: EvalRatchetNoiseFloor | undefined;
}): EvalRunPolicy {
  return {
    sliceTolerance: suite.sliceTolerance ?? 0,
    ...(suite.driftMinSamples === undefined ? {} : { driftMinSamples: suite.driftMinSamples }),
    ...(suite.pareto === undefined ? {} : { pareto: suite.pareto }),
    ratchetNoiseFloor: { ...DEFAULT_RATCHET_NOISE_FLOOR, ...suite.ratchetNoiseFloor },
  };
}
