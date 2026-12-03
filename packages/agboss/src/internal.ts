/**
 * `@agboss/core/internal` — the framework internals the `agboss` CLI (packages/agboss-cli) is built
 * on (#205): environment and model checks, describe data, golden sets, replay, the template renderer.
 *
 * Not public API: no semver promise, and examples and projects may not import it — the
 * `agboss/no-internal-import` rule of `@agboss/core/eslint` refuses it (#818). Its API report (api/agboss-internal.api.md) shows the CLI's
 * contract in review. The CLI depends on the exact same `@agboss/core` version: they ship together.
 */
export { createStartComponents } from "./app/start-components.js";
export { renderTemplate } from "./components/render-template.js";
export {
  COMPONENT_DECORATORS,
  type ComponentDecoratorName,
} from "./components/component-decorators.js";
export { ProfileError, ProfileErrorReason } from "./config/profile-error.js";
export { profileProblemsOf, type ProfileProblem } from "./config/check-profiles.js";
export { configJsonSchemaOf } from "./config/config-json-schema.js";
export type { AGBossErrorOptions, ErrorDetails, MessageErrorOptions } from "./core/errors.js";
export { backtraceModeOf } from "./core/diagnostics/backtrace.js";
export {
  renderDiagnostic,
  type Diagnostic,
  type RenderOptions,
} from "./core/diagnostics/render-diagnostic.js";
export {
  explainedRuleCodes,
  ruleExplanationOf,
  type RuleExplanation,
} from "./core/diagnostics/rule-catalog.js";
export { diagnosticOfViolation } from "./graph/rule-diagnostic.js";
export { describeServices } from "./describe/describe-workflow.js";
export { workflowSnapshotOf, type WorkflowSnapshot } from "./describe/snapshot.js";
export { contractsOf, type ApplicationContracts } from "./describe/contracts.js";
export {
  checkFederation,
  FederationProblemCode,
  type BlastRadiusEntry,
  type FederationMember,
  type FederationProblem,
  type FederationReport,
} from "./federation/federation.js";
export { federationMemberOf, type SnapshotReading } from "./federation/federation-snapshot.js";
export {
  describeAssembledApplication,
  type ApplicationDescription,
} from "./describe/describe-application.js";
export {
  describedTreeOf,
  type DescribedChild,
  type DescribedLaunch,
  type DescribedTree,
  type DescribedWorkflowTree,
} from "./describe/tree.js";
export {
  ChannelImplementationReason,
  describedChannelsOf,
  type DescribedChannel,
} from "./describe/channels.js";
export {
  describedPiiPoliciesOf,
  type DescribedPiiPolicy,
  type DescribedPiiRule,
} from "./describe/pii-policies.js";
export {
  WorstCaseMeasure,
  worstCaseReportLines,
  worstCaseRowsOf,
  type WorstCaseLimits,
  type WorstCaseRow,
} from "./describe/worst-case-report.js";
export type { WorstCase, WorstCaseChild } from "./flow/analyse/worst-case.js";
export {
  invalidVariablesOf,
  referencedVariablesOf,
  unsetVariablesOf,
  type InvalidVariable,
} from "./application/referenced-variables.js";
export { VariableUse, type ProcessVariable } from "./environments/process-variable.js";
export { compareBundleProfiles } from "./eval/compare-profiles.js";
export { formatComparison } from "./eval/compare-report.js";
export { evaluate } from "./eval/eval.js";
export { checkEvalSuite, evalSuiteWarningsOf } from "./eval/suite/check-suite.js";
export { runSuiteOn, type EvalRunOptions } from "./eval/run/run-suite.js";
export { runEvalSuiteWith } from "./eval/run/public-run.js";
export { runNodeSuite, suiteDirOf } from "./eval/run/node-run.js";
export type { NodeRunOptions } from "./eval/run/node-types.js";
export { evalSuiteOf } from "./eval/suite/eval-suite.decorator.js";
export { compareEvalSuiteWith } from "./eval/run/compare-suite.js";
export { loadEvalSuites, type FoundEvalSuite } from "./loader/load-eval-suites.js";
export {
  builtApplicationOf,
  createAppWith,
  type BuildApplicationOptions,
  type BuiltApplication,
} from "./application/create-app.js";
export {
  openExecutionHistory,
  type OpenedExecutionHistory,
} from "./application/execution-history-store.js";
export {
  evalCaseDraftOf,
  observedExecutionOf,
  type DraftPause,
  type DraftToolCall,
  type DraftTurn,
  type EvalCaseDraft,
  type ObservedExecution,
  type ObservedTurn,
} from "./eval/case-from-execution.js";
export {
  EXECUTION_RECORD_KIND,
  exportedRecordLine,
  historyRecordsOf,
  type HistoryExportQuery,
} from "./infrastructure/execution-history-export.js";
export { compareEvalRuns } from "./eval/run/compare-runs.js";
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
export {
  failureTaxonomyOf,
  type EvalFailureTag,
  type EvalFailureTaxonomyRead,
} from "./eval/calibrate/taxonomy.js";
export {
  attemptDivergenceOf,
  AttemptDivergenceReason,
  type AttemptDivergence,
} from "./eval/run/divergence.js";
export { goldenFile, goldenFromRecent, loadGolden, saveGolden } from "./eval/golden.js";
export { replay } from "./eval/replay.js";
export { CostCategory, CostSource, type CostLine, CostReport } from "./finops/usage.js";
export { flowLines } from "./flow/print.js";
export { childLines, inputLines } from "./describe/inputs.js";
export {
  applicationWarningsOf,
  describedApplicationOf,
  type ApplicationFacts,
  type DescribedBudget,
  type DescribedExecutionBudget,
} from "./describe/application.js";
export type { DescribedModelProvider } from "./describe/model-providers.js";
export { describedLimitsOf, worstCaseLimitsOf, type DescribedLimits } from "./describe/limits.js";
export { stepsRangeOf, type StepsRange } from "./flow/analyse/steps.js";
export { executeWithoutInputCheck } from "./app/execute-without-input-check.js";
export { contextsOutsideExecution, type RuntimeContexts } from "./flow/context/runtime-contexts.js";
export {
  defaultSourceOf,
  DefaultsLevel,
  type DefaultSource,
  type DefaultsLevels,
} from "./config/defaults.js";
export { loadApplicationClass } from "./loader/load-application.js";
export { textRequestOf, type StartRequest } from "./flow/runtime/start-input.js";
export { GENERATED_TYPES_FILE } from "./flow/types/generate.js";
export {
  FlowTypesStatus,
  writeFlowTypes,
  type FlowTypesResult,
  type FlowTypesWrite,
} from "./flow/types/write.js";
export { checkModelUses } from "./models/check.js";
export { problemLine } from "./models/problems.js";
export { ModelProviderDirectory } from "./models/resolve.js";
export { type ProviderFetch } from "./models/resilient-fetch.js";
export { modelUsesOf, type ModelUse } from "./models/uses.js";
export { directoryOf, modelSummaryOf } from "./models/workflow-models.js";
export { applicationModelUsesOf, resolvedModelUsesOf } from "./models/resolution.js";
export { frameworkPackageJson } from "./package-json.js";
export { type ExecutionStreamEvent, type StreamStep } from "./run/types.js";
export { childSourcesIn, configSnapshot, type ChildSnapshotSources } from "./run/versions.js";
export { shortVersion, versionOf } from "./turns/index.js";
export { isMcpFacade } from "./tools/index.js";
export { allowancesOf } from "./components/allowances.js";
export { applicationOf, type AssembledApplication } from "./application/assemble.js";
export { deferredEnvResolverOf, envResolverOf, profileEnvOf } from "./application/env-overrides.js";
export { migratedDatabaseOf, type DatabaseMigrationRun } from "./storage/storage-migrate.js";
export { startsOfApplication, type ApplicationStart } from "./application/application-starts.js";
export { startInputIssuesOf } from "./flow/runtime/start-input-issues.js";
// public in `@agboss/core/testing` too (#818); the CLI's `agboss studio` takes it from here
export { studioOf, studioOfWith, type StudioGraphs, type StudioOptions } from "./studio.js";
export { compareProfilesWith } from "./eval/compare-profiles.js";
export type { KnowledgeRetrieval, KnowledgeRetrieve, KnowledgeSource } from "./rag/types.js";
export {
  cassetteFilesUnder,
  checkCassettes,
  type CassetteCheck,
  type StaleCassette,
} from "./testing/vcr-check.js";
export * from "./internal-a2a.js";
export * from "./internal-run.js";
export * from "./internal-routers.js";
export * from "./internal-surface.js";
// assembly internals (#834): an app's and a workflow's dependencies, the observers' manager
export * from "./app/app-deps.js";
export type { GraphDeps } from "./graph/deps.js";
export * from "./core/observer-manager.js";
// #895: the assembly a unit test reads; `testWith` and `testTool` are the testing API
export { workflowOf } from "./testing/workflow-of.js";
export { toolOf } from "./components/runtime.js";
export { OBSERVER_HOOKS, type ObserverClass, type ObserverHook } from "./core/observer-hooks.js";
export type { HookResult } from "./core/hook-result.js";
export type { AuditLogHooks } from "./flow/observers/audit-log.js";
export * from "./internal-cancel.js";
