export * from "./internal-expectations.js";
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
export { checkedJudgeOf } from "./components/judge-parts.js";
export { calibrateJudges, type EvalCalibrationResult } from "./eval/calibrate/calibrate.js";
export {
  calibrationLabelsOf,
  evalLabelOf,
  evalLabelsOf,
  labelsWith,
  type EvalLabelRead,
  type EvalLabelsRead,
} from "./eval/calibrate/labels.js";
export {
  calibrateTraceScores,
  traceScoresOf,
  type TraceScoreEntry,
  type TraceScoresRead,
} from "./eval/calibrate/traces.js";
export {
  CalibrateBudgetExceeded,
  liveReportInputsOf,
  liveTraceRecordsOf,
  runLiveFixturesCalibration,
  runLiveReportCalibration,
  runLiveTracesCalibration,
  type LiveCalibrationOutcome,
  type LiveReportInput,
  type LiveReportInputsRead,
  type LiveTraceRecord,
  type LiveTraceRecordsRead,
} from "./eval/calibrate/live.js";
