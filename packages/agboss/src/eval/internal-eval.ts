/** What the CLI takes of the eval suites of one node (#862, #870), through `@agboss/core/internal`. */
export { runNodeSuite, suiteDirOf } from "./run/node-run.js";
export type { NodeRunOptions } from "./run/node-types.js";
export { seedSuite, type EvalDraftsFile } from "./seed/seed.js";
export { draftOfRun, EvalDraftNameTakenError, withDraft } from "./seed/draft-of-run.js";
export {
  EVAL_DRAFTS_KIND,
  EvalDraftSource,
  type EvalDraft,
  type EvalDraftVariantRelation,
} from "./seed/draft.js";
export {
  generateVariantDrafts,
  mergeVariantDrafts,
  parseDraftsFile,
  variantPromptOf,
  type DraftsFileRead,
  type GenerateVariantsOptions,
  type GenerateVariantsResult,
  type VariantCaseSeed,
  type VariantRefusal,
  type VariantSuiteKind,
  type VariantWorld,
} from "./seed/variants.js";
export {
  variantCasesOf,
  variantGeneratorOf,
  variantsWorldOf,
  type BuiltVariantWorld,
  type VariantGenerator,
} from "./seed/variants-world.js";
export { evalSuiteOf, writtenCasesOf, type EvalSuiteMeta } from "./suite/eval-suite.decorator.js";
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
  type JudgeGateCacheWant,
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
  pseudonymOf,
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

/** The replay cache (#863): the dependency manifest, the entry that rests on it and the session `--replay-unchanged` hands a run. */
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
export {
  entryOf as replayEntryOf,
  lookupOf as replayLookupOf,
  REPLAY_ENTRY_SCHEMA,
  replayFileOf,
  type ReplayEntry,
  type ReplayKeyParts,
  type ReplayKind,
  type ReplayLookup,
  type ReplayMiss,
} from "./replay/entry.js";
export {
  previewOf as replayPreviewOf,
  type EvalReplay,
  type ReplayDecision,
  type ReplayStore,
} from "./replay/session.js";
export {
  cacheAttestationPayloadOf,
  cacheAttestationProblemOf,
  cacheBodyOf,
  cacheDigestOf,
  cacheEntryProblemOf,
  EVAL_CACHE_ATTESTATION_FILE,
  EVAL_CACHE_ATTESTATION_NAMESPACE,
  EVAL_CACHE_ATTESTATION_SCHEMA,
  isAttestedCacheName,
  parseCacheAttestation,
  type EvalCacheAttestation,
  type EvalCacheAttestationFile,
  type EvalCacheBody,
} from "./replay/attestation.js";
export {
  rescoreReport,
  type JudgeRescorer,
  type RescoreOutcome,
  type RescoreTarget,
} from "./rescore/rescore-report.js";
export { rescorerOf, RescoreBudgetExceeded, type RescoreLive } from "./rescore/rescorer.js";
export { runAskOf as replayRunAskOf } from "./replay/run-replay.js";
export {
  judgeReplayManifestOf,
  nodeReplayManifestOf,
  stepNodesOf,
  stepReplayManifestOf,
  type ReplayWorld,
} from "./replay/world.js";
export { targetIdentityOf, type TargetIdentity } from "./replay/world-target.js";
export { replayReportOf } from "./replay/report.js";
export {
  shadowReplay,
  type ShadowReplayOptions,
  type ShadowReplayRun,
} from "./shadow/shadow-replay.js";
export {
  ShadowBoundary,
  ShadowDivergenceKind,
  ShadowEnd,
  type ShadowBoundaryMiss,
  type ShadowReplay,
  type ShadowSide,
  type ShadowSkipped,
} from "./shadow/shadow-kinds.js";
export { ShadowBoundaryError } from "./shadow/shadow-boundary-error.js";
export {
  ShadowJudgeOutcome,
  type ShadowJudge,
  type ShadowJudgeVerdict,
} from "./shadow/shadow-judges.js";
