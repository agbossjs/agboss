/** `@agboss/core/internal`: the eval run artifact's comparison, reader and judge calibration the CLI uses (split out of internal.ts). */
export { compareEvalRuns } from "./eval/run/compare-runs.js";
export {
  classifyRegression,
  correlatedProvidersOf,
  DEFAULT_DRIFT_MIN_SAMPLES,
  driftOfCase,
  driftOfComparison,
  unpinnedDependenciesOf,
  wilsonInterval,
  type DependencyFacts,
  type DriftContext,
  type RegressedSuite,
  type RegressionFacts,
} from "./eval/drift/index.js";
export type { ChaosOptions } from "./eval/chaos/chaos-failure.js";
export { evalRunReportOf, type EvalRunReportRead } from "./eval/run/read-report.js";
export { isJudgeResult } from "./eval/run/report.js";
export { calibrateJudges, type EvalCalibrationResult } from "./eval/calibrate/calibrate.js";
export {
  evalLabelOf,
  evalLabelsOf,
  labelsWith,
  type EvalLabelRead,
  type EvalLabelsRead,
} from "./eval/calibrate/labels.js";
