import {
  DEFAULT_DRIFT_MIN_SAMPLES,
  DRIFT_CONFIDENCE_LEVEL,
  DriftClassification,
  type CorrelatedProvider,
  type DriftReason,
  type EvalDriftAssessment,
  type PassCounts,
  type UnpinnedDependency,
} from "./drift-types.js";
import { checkedCounts, isIntervalBelow, wilsonInterval } from "./wilson.js";

/** What the classifier reads of one regression: the pass counts either side and what is known of the run. */
export interface RegressionFacts {
  /** The node's dependency manifest (#863) changed since the baseline: the change decides, not the provider. */
  readonly manifestChanged: boolean;
  /** A judge that scored it is not reliable (#871): nothing it scored says what moved. */
  readonly judgeUnreliable?: boolean;
  readonly baseline: PassCounts;
  readonly candidate: PassCounts;
  /** Executed runs, both sides, a verdict needs; a whole number from 5 (default 5). */
  readonly minSampleCount?: number;
  readonly unpinnedDependencies: readonly UnpinnedDependency[];
  /** Suites that share a `(provider, model)` and regressed together. */
  readonly correlatedProviders: readonly CorrelatedProvider[];
}

/** A minimum under 5 is no minimum: below it Wilson intervals of 0 and all of the runs may still part. */
function checkedMinimum(minSampleCount: number | undefined): number {
  const minimum = minSampleCount ?? DEFAULT_DRIFT_MIN_SAMPLES;
  if (!Number.isSafeInteger(minimum) || minimum < DEFAULT_DRIFT_MIN_SAMPLES)
    throw new RangeError(
      `minSampleCount is a whole number from ${String(DEFAULT_DRIFT_MIN_SAMPLES)}, got ${String(minimum)}`,
    );
  return minimum;
}

/** The finding and why, in the fixed order of decision 126: judge, then the manifest, then the samples, then the evidence. */
function decide(
  facts: RegressionFacts,
  isDisjoint: boolean,
  minimum: number,
): { readonly kind: DriftClassification; readonly reason: DriftReason } {
  if (facts.judgeUnreliable === true)
    return { kind: DriftClassification.Inconclusive, reason: "judge-unreliable" };
  if (facts.manifestChanged)
    return { kind: DriftClassification.RegressionDetected, reason: "manifest-changed" };
  const isCorrelated = facts.correlatedProviders.length > 0;
  const isShort = Math.min(facts.baseline.executed, facts.candidate.executed) < minimum;
  if (isShort && !isCorrelated)
    return { kind: DriftClassification.Inconclusive, reason: "insufficient-samples" };
  if (isDisjoint)
    return { kind: DriftClassification.SuspectedProviderDrift, reason: "intervals-disjoint" };
  if (isCorrelated)
    return { kind: DriftClassification.SuspectedProviderDrift, reason: "correlated-regression" };
  return { kind: DriftClassification.Inconclusive, reason: "intervals-overlap" };
}

/**
 * Tells what a regression is (#866, decision 126), never more than a suspicion: the run is judged by the
 * 95 % Wilson intervals of both pass rates; the candidate's upper bound under the baseline's lower is a drop
 * beyond the baseline's variance. Called for a regression that exists; says nothing of one that does not.
 */
export function classifyRegression(facts: RegressionFacts): EvalDriftAssessment {
  const baseline = checkedCounts(facts.baseline);
  const candidate = checkedCounts(facts.candidate);
  const minimum = checkedMinimum(facts.minSampleCount);
  const intervals = { baseline: wilsonInterval(baseline), candidate: wilsonInterval(candidate) };
  const { kind, reason } = decide(
    facts,
    isIntervalBelow(intervals.candidate, intervals.baseline),
    minimum,
  );
  return {
    kind,
    sampleCount: { baseline: baseline.executed, candidate: candidate.executed },
    confidenceLevel: DRIFT_CONFIDENCE_LEVEL,
    intervals,
    unpinnedDependencies: facts.unpinnedDependencies,
    ...(facts.correlatedProviders.length === 0
      ? {}
      : { correlatedProviders: facts.correlatedProviders }),
    reason,
  };
}
