/**
 * What a drop of quality is told to be (#866, decision 126): three findings, each less than a proof. A regression
 * with the node's manifest unchanged is never CONFIRMED provider drift — that needs the canaries of #1479.
 */

/** The finding about a regression. */
export enum DriftClassification {
  /** Quality dropped against the baseline and the root cause is not isolated (the manifest changed, so the change is the first suspect). */
  RegressionDetected = "RegressionDetected",
  /** The manifest is unchanged and the drop is beyond the baseline's variance, or shows in several suites that share a model: the provider may have moved. */
  SuspectedProviderDrift = "suspected-provider-drift",
  /** Too few samples, an unreliable judge, or signals that do not decide. */
  Inconclusive = "inconclusive",
}

/** Why the finding is what it is. */
export type DriftReason =
  | "judge-unreliable"
  | "manifest-changed"
  | "insufficient-samples"
  | "intervals-disjoint"
  | "correlated-regression"
  | "intervals-overlap";

/** A confidence interval of a pass rate, from 0 to 1. */
export interface PassRateInterval {
  /** The lowest pass rate the runs allow at this confidence. */
  readonly lower: number;
  /** The highest pass rate the runs allow at this confidence. */
  readonly upper: number;
}

/** What an interval is: 95 % (`z = 1.96`) — written in the assessment so a reader need not know it. */
export const DRIFT_CONFIDENCE_LEVEL = 0.95 as const;

/** The runs behind a pass rate: those that ran, never those planned. */
export interface PassCounts {
  readonly passed: number;
  readonly executed: number;
}

/** The smallest number of executed runs, on both sides, that a verdict of drift is read from (decision 126). */
export const DEFAULT_DRIFT_MIN_SAMPLES = 5;

/** What an alternative explanation of a drop is: a part of the run that nothing pins. */
export type UnpinnedKind =
  "model-alias" | "rag" | "live-tool" | "live-mcp" | "live-a2a" | "live-action" | "live-channel";

/** One dependency that can move behind the build's back: listed beside every drift finding. */
export interface UnpinnedDependency {
  /** What kind of dependency it is. */
  readonly kind: UnpinnedKind;
  /** The component, knowledge base or boundary by its name. */
  readonly name: string;
  /** Why nothing pins it, in a sentence: no model or stored text. */
  readonly detail: string;
}

/** A `(provider, model)` pair whose suites regressed together. */
export interface CorrelatedProvider {
  /** The provider that serves the model. */
  readonly provider: string;
  /** The model the suites share. */
  readonly model: string;
  /** The distinct suites, sorted, at least two. */
  readonly suites: readonly string[];
}

/** The finding about a run or a case: a classification with the evidence it stands on. */
export interface EvalDriftAssessment {
  /** The finding. */
  readonly kind: DriftClassification;
  /** The executed runs behind each pass rate. */
  readonly sampleCount: { readonly baseline: number; readonly candidate: number };
  /** The confidence of the intervals: 95 %. */
  readonly confidenceLevel: 0.95;
  /** The Wilson interval of each pass rate. */
  readonly intervals: {
    readonly baseline: PassRateInterval;
    readonly candidate: PassRateInterval;
  };
  /** The other explanations still open, beside the provider's. */
  readonly unpinnedDependencies: readonly UnpinnedDependency[];
  /** Present only when suites that share a model regressed together. */
  readonly correlatedProviders?: readonly CorrelatedProvider[];
  /** Why the finding is what it is. */
  readonly reason: DriftReason;
}
