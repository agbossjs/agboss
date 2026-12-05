/** What the CLI takes of the eval suites of one node (#862, #870), through `@agboss/core/internal`. */
export { runNodeSuite, suiteDirOf } from "./run/node-run.js";
export type { NodeRunOptions } from "./run/node-types.js";
export { seedSuite, type EvalDraftsFile } from "./seed/seed.js";
export { draftOfRun, EvalDraftNameTakenError, withDraft } from "./seed/draft-of-run.js";
export { EVAL_DRAFTS_KIND, type EvalDraft } from "./seed/draft.js";
export { evalSuiteOf, writtenCasesOf } from "./suite/eval-suite.decorator.js";
export { hiddenSuiteOf } from "./suite/hidden-suite.js";
export { evalCasesSchemaOf } from "./suite/cases-schema.js";
export {
  MAX_DATASET_RECORDS,
  parseDatasetRecords,
  readDatasetRecords,
  type DatasetRead,
} from "./suite/dataset-records.js";
export {
  surrogatedCaseDraft,
  surrogatedSeedDraft,
  type Surrogated,
  type SurrogateShapes,
} from "./case-surrogates.js";
export {
  createSurrogates,
  surrogateSaltFingerprint,
  surrogateSaltOf,
  type FieldSurrogateGenerator,
  type SurrogateOptions,
  type SurrogateStream,
  type Surrogates,
} from "../pii/surrogate/index.js";

/** The Judge Gate beyond its public core (#871): the application's judge as `judgeOnce`, the verdict cache, the coverage check. */
export { fixtureJudgeOf } from "./judge-gate/fixture-judge.js";
export {
  effectiveTtlOf,
  entryOf as judgeGateCacheEntryOf,
  hitOf as judgeGateCacheHitOf,
  isCacheBypassed,
  JudgeGateTrigger,
  judgeGateCacheKey,
  ttlOf as judgeGateTtlOf,
  type JudgeGateCacheEntry,
} from "./judge-gate/cache.js";
export { unapprovedFixtureProblems, type JudgeFixtureStanding } from "./judge-gate/coverage.js";
export { judgeWorldsOf } from "./judge-gate/judge-world.js";
export { SEED_COUNTS, seedJudgeDrafts, type SeedJudgeResult } from "./judge-gate/seed-judge.js";
export { seedGeneratorOf, seedWorldOf } from "./judge-gate/seed-judge-world.js";
export {
  gateSuiteJudges,
  modelJudgesOf,
  type JudgeGateStore,
  type JudgeGateVerdict,
  type SuiteGateOptions,
} from "./judge-gate/suite-gate.js";
// `agboss eval mine-traces` (#1030): kept executions clustered at $0
export {
  DISAGREEMENT_KIND,
  DRAFTED_BUCKETS,
  disagreementLineOf,
  draftsOf,
  Miner,
  MiningBucket,
  perBucket,
  type MiningReport,
  type Signal,
} from "./mine/index.js";

/** `agboss eval plan` (#863): what a run would do, counted at $0. */
export { planOfSuite, type CasePlan, type PlanOptions, type SuitePlan } from "./run/plan.js";

/** `agboss eval score-traces` (#865): kept executions scored against the checks of an `@EvalSuite`, no model re-run. */
export {
  SCORE_ANOMALY_CODE,
  TRACE_SCORE_KIND,
  TraceCheckSkip,
  type TraceCheckScore,
  type TraceScore,
  type TraceScoresSummary,
} from "./score/score-types.js";
export { scoreTraces, type ScoreTracesOptions } from "./score/score-traces.js";
export { traceScorerOf, type TraceScorer } from "./score/score-trace.js";

/** The dependency manifests of the replay cache (#863 PR B): a suite's node and a model judge, canonical and OS-portable. */
export {
  invalidationsOf,
  invalidationText,
  isReplayable,
  manifestDigestOf,
  portablePartName,
  replayManifestOf,
  REPLAY_MANIFEST_VERSION,
  type Invalidation,
  type ReplayManifest,
  type UnpinnedParts,
} from "./replay/manifest.js";
export { judgeReplayManifestOf, nodeReplayManifestOf, type ReplayWorld } from "./replay/world.js";
