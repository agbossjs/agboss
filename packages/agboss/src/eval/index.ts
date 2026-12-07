/**
 * `@agboss/core/eval` (#396): eval suites — `@EvalSuite` in `eval-suites/<name>.eval-suite.ts` and the
 * builders of its cases and checks. Decorators and builders only: nothing runs at import; the
 * runner (`agboss eval run --suite <name>`) belongs to the CLI and loads on demand.
 */
export {
  EvalSuite,
  type EvalNodeSuiteOptions,
  type EvalSuiteCommon,
  type EvalSuiteMeta,
  type EvalSuiteOptions,
} from "./suite/eval-suite.decorator.js";
export { createFilesystemHoldoutStore } from "./holdout/filesystem-store.js";
export { HoldoutStoreError, type HoldoutStore, type HoldoutStoreFailure } from "./holdout/store.js";
export {
  ToolEvalMode,
  type EvalGiven,
  type EvalNodeExpected,
  type GivenA2A,
  type GivenMcp,
  type GivenRag,
  type GivenTool,
} from "./suite/node-case.js";
export {
  customRelation,
  expectedFinish,
  expectedRoute,
  mustClarify,
  sameDecision,
  sameRoute,
  VariantRelationKind,
  type CustomRelationCheck,
  type CustomRelationResult,
  type EvalObserved,
  type VariantRelation,
} from "./suite/variant-relation.js";
export {
  evalCase,
  pastTurn,
  type PastTurnOptions,
  turn,
  variant,
  type EvalVariant,
  type EvalCase,
  type EvalCaseOf,
  type EvalPastTurn,
  type EvalTurn,
  type EvalValueOf,
} from "./suite/cases.js";
export {
  answerPause,
  replyToPause,
  type EvalPauseOptions,
  type EvalPauseScript,
} from "./suite/pauses.js";
export {
  passTime,
  reassignPause,
  type EvalPassTime,
  type EvalPauseStep,
  type EvalReassign,
  type EvalReassignOptions,
} from "./suite/pause-steps.js";
export type { EvalAttempt, EvalAttemptHook } from "./suite/attempts.js";
export { CheckStatus, EvalCascade } from "./suite/checks.js";
export {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalCheckKind,
  EvalRunMode,
  EvalStopReason,
  type EvalCaseReport,
  type EvalCheckResult,
  type EvalPassOutcome,
  type EvalRunComponent,
  type EvalRunError,
  type EvalRunReport,
  type EvalRunResult,
  type EvalRunSchemaVersion,
  type EvalRunSpend,
  type EvalRunSummary,
} from "./run/report.js";
export type {
  EvalReplayDecisionReport,
  EvalReplayedCheck,
  EvalReplayedCost,
  EvalReplayedRun,
  EvalReplayReport,
  EvalReplaySession,
} from "./run/report-replay.js";
export type { EvalModelUse } from "./run/ran-on.js";
export type { EvalJudgedSnapshot } from "./run/judged-snapshot.js";
export type {
  EvalCaseExpectation,
  EvalChildTrace,
  EvalCompensationTrace,
  EvalExecutionTrace,
  EvalExpectedToolCallTrace,
  EvalGuardrailDecisionTrace,
  EvalHandledErrorTrace,
  EvalJudgeVerdictTrace,
  EvalModelCallTrace,
  EvalPauseTrace,
  EvalStepTrace,
  EvalTrajectory,
  EvalToolCallTrace,
  EvalTraceError,
} from "./run/trace.js";
export { ChaosFailure, type EvalRunChaos } from "./chaos/chaos-failure.js";
export {
  DriftClassification,
  type CorrelatedProvider,
  type DriftReason,
  type EvalDriftAssessment,
  type PassRateInterval,
  type UnpinnedDependency,
  type UnpinnedKind,
} from "./drift/index.js";
export {
  CaseComparison,
  type EvalCaseComparison,
  type EvalCasePasses,
  type EvalRunComparison,
} from "./run/comparison.js";
export type {
  EvalCalibration,
  EvalConfusionMatrix,
  EvalDisagreement,
  EvalJudgeCalibration,
  EvalLabel,
  EvalMetricGroup,
  EvalMetricValue,
  EvalRaterAgreement,
  EvalScoreCounts,
} from "./calibrate/calibration.js";
export {
  toolCall,
  toolInvariant,
  type EvalToolExpectations,
  type ExpectedToolCall,
  type ToolInputPartialOf,
  type ToolInvariant,
} from "./suite/tool-expectations.js";
export type { EvalRetrievalData } from "./suite/retrieval-expectations.js";
export type { RetrievalExpectation } from "../rag/retrieval-evaluation.js";
/** @beta Type machinery of the eval cases: not a contract, names may change. */
export type * as EvalTypes from "./eval-types.js";
export { runEvalSuite, type RunEvalSuiteOptions } from "./run/public-run.js";
export {
  compareEvalSuite,
  type CompareEvalSuiteOptions,
  type EvalComparisonVariant,
  type EvalSuiteComparison,
  type EvalVariantReport,
} from "./run/compare-suite.js";
export type { ChaosOptions } from "./chaos/chaos-failure.js";
export type { EvalRuleCode } from "./suite/eval-rule-codes.js";
export {
  isPassExpected,
  JudgeFixtureKind,
  readJudgeFixtures,
  type JudgeFixture,
  type JudgeFixturesRead,
} from "./judge-gate/fixtures.js";
export {
  evaluateJudgeGate,
  JUDGE_GATE_TOLERANCES,
  JudgeGateOutcome,
  JudgeGateProfile,
  rateOf,
  type JudgeGateProblem,
  type JudgeGateRate,
  type JudgeGateReport,
  type JudgeGateTolerances,
  type JudgeTrial,
} from "./judge-gate/gate.js";
export {
  runJudgeGate,
  type JudgeGateRun,
  type JudgeOnce,
  type JudgeOnceResult,
  type RunJudgeGateOptions,
} from "./judge-gate/run.js";
export { EvalBudgetLimit, type EvalBudget, type EvalBudgetReport } from "./run/spend-meter.js";
export { EvalTier } from "./suite/tier.js";
export {
  DEFAULT_RATCHET_NOISE_FLOOR,
  type EvalPareto,
  type EvalRatchetNoiseFloor,
  type EvalRunPolicy,
  type EvalSlicePath,
} from "./suite/policy.js";
export type { EvalCaseMetrics } from "./run/case-metrics.js";
export {
  EvalParetoMetric,
  type EvalGateComparison,
  type EvalParetoBreach,
  type EvalSliceComparison,
} from "./run/compare-gates.js";
export {
  FailureAttribution,
  type CaseAttribution,
  type IntentDriftSuspected,
} from "./intent/failure-attribution.js";
export type { IntentEvidence } from "./intent/intent-change.js";
