export { classifyRegression, type RegressionFacts } from "./classify-regression.js";
export {
  correlatedProvidersOf,
  MIN_CORRELATED_SUITES,
  type RegressedSuite,
} from "./correlation.js";
export {
  DEFAULT_DRIFT_MIN_SAMPLES,
  DRIFT_CONFIDENCE_LEVEL,
  DriftClassification,
  type CorrelatedProvider,
  type DriftReason,
  type EvalDriftAssessment,
  type PassCounts,
  type PassRateInterval,
  type UnpinnedDependency,
  type UnpinnedKind,
} from "./drift-types.js";
export { driftOfCase, driftOfComparison, type DriftContext } from "./run-drift.js";
export { unpinnedDependenciesOf, type DependencyFacts, type LiveBoundaryKind } from "./unpinned.js";
export { wilsonInterval } from "./wilson.js";
