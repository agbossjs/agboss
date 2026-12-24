import { NO_METRICS } from "../../infrastructure/reflection-rollup-merge.js";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type {
  AnomalyBucketKind,
  NodeRollupMetrics,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionFeedbackDelta,
  ReflectionRollupBucket,
  ReflectionRollupDelta,
} from "../../infrastructure/reflection-rollup-types.js";

/** The reflection rollup contract's data: deltas and samples the cases write (#1664). */

export const HOUR_MS = 3_600_000;
/** The start of the hour the cases write to. */
export const HOUR = Date.UTC(2026, 11, 23, 10);
/** After every expiry the cases give. */
export const LONG_AFTER = new Date(Date.UTC(2027, 5, 1));

/** Every bucket the store keeps, of one tenant when it is given: the live slices, then the shadow dry runs. */
export async function everyBucket(
  store: ReflectionRollupRepository,
  tenantId?: string,
): Promise<readonly ReflectionRollupBucket[]> {
  const live = await store.queryBuckets({ tenantId, scope: "include-canaries" });
  return [...live, ...(await store.queryBuckets({ tenantId, scope: "shadow-only" }))];
}

/** The ids of tenant "acme"'s samples, the live canaries' included, newest first; `more` changes the filter. */
export const idsOf = async (
  store: ReflectionRollupRepository,
  more: Partial<Parameters<ReflectionRollupRepository["listAnomalies"]>[0]> = {},
): Promise<readonly string[]> =>
  (
    await store.listAnomalies({ tenantId: "acme", scope: "include-canaries", limit: 100, ...more })
  ).map((sample) => sample.anomalyId);

/** A node that visited `visits` times and nothing else. */
export const nodeOf = (
  visits: number,
  more: Partial<NodeRollupMetrics> = {},
): NodeRollupMetrics => ({
  visits,
  errors: 0,
  judgeRetries: 0,
  judgeFailures: 0,
  maxVisitsHits: 0,
  toolSpins: 0,
  guardrailBlocks: 0,
  pauseOpened: 0,
  pauseExpiredOrAbandoned: 0,
  toolApprovalsDeclinedOrEdited: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  spendMicros: 0,
  latencyBuckets: [0, 0, 0, 0, 0, 0, 0, 0, 0],
  ...more,
});

/** The counters of a delta: none but the given ones. */
export const metricsOf = (
  more: Partial<ReflectionBucketMetrics> = {},
): ReflectionBucketMetrics => ({
  ...NO_METRICS,
  ...more,
});

let runs = 0;
/** A run no other delta is of: the store counts one run once. */
const newRun = (): string => {
  runs += 1;
  return `run-${String(runs)}`;
};

/** A delta of `hour`, of a run of its own, for the application's tenant "acme" and its workflow "support"; `over` changes any field. */
export const deltaOf = (over: Partial<ReflectionRollupDelta> = {}): ReflectionRollupDelta => ({
  tenantId: "acme",
  rootExecutionId: newRun(),
  bucketStartMs: HOUR,
  bucketWidthMs: HOUR_MS,
  workflow: "support",
  buildId: "build-1",
  profile: "default",
  experimentId: "",
  variantId: "",
  isShadowDryRun: false,
  runPhase: "ended",
  countedUntil: new Date(Date.UTC(2027, 0, 1)),
  metrics: metricsOf({ totalRuns: 1, succeededRuns: 1 }),
  expiresAt: new Date(Date.UTC(2027, 0, 1)),
  anomalyReservoirPerBucket: 25,
  ...over,
});

/** A feedback delta of the same bucket. */
export const feedbackOf = (
  over: Partial<ReflectionFeedbackDelta> = {},
): ReflectionFeedbackDelta => ({
  tenantId: "acme",
  rootExecutionId: newRun(),
  bucketStartMs: HOUR,
  bucketWidthMs: HOUR_MS,
  workflow: "support",
  buildId: "build-1",
  profile: "default",
  experimentId: "",
  variantId: "",
  isShadowDryRun: false,
  feedbackPositive: 0,
  feedbackNegative: 1,
  judgeHumanDisagreements: 0,
  expiresAt: new Date(Date.UTC(2027, 0, 1)),
  anomalyReservoirPerBucket: 25,
  ...over,
});

/** A sample `anomalyId`, recorded `minute` minutes into the hour; `over` changes any field. */
export const sampleOf = (
  anomalyId: string,
  minute = 0,
  over: Partial<ReflectionAnomalySample> = {},
): ReflectionAnomalySample => ({
  tenantId: "acme",
  anomalyId,
  executionId: `exec-${anomalyId}`,
  threadId: "thread-1",
  workflow: "support",
  buildId: "build-1",
  profile: "default",
  bucketKind: "tool-spin" satisfies AnomalyBucketKind,
  recordedAt: new Date(HOUR + minute * 60_000),
  spendMicros: 1200,
  durationMs: 3400,
  structuralSummaryJson: '{"nodes":["triage","answer"]}',
  maskedPreviewPayload: null,
  expiresAt: new Date(Date.UTC(2027, 0, 1)),
  ...over,
});

/** What a delta must share with the sample it brings: its run, its workflow, its build and its slice. */
const keysOf = (sample: ReflectionAnomalySample) => ({
  tenantId: sample.tenantId,
  rootExecutionId: sample.executionId,
  workflow: sample.workflow,
  buildId: sample.buildId,
  profile: sample.profile,
  experimentId: sample.experimentId ?? "",
  variantId: sample.variantId ?? "",
  isShadowDryRun: sample.isShadowDryRun === true,
});

/** Writes the run of `sample` with it; `over` changes any field of the delta. */
export const recordSample = (
  store: ReflectionRollupRepository,
  sample: ReflectionAnomalySample,
  over: Partial<ReflectionRollupDelta> = {},
): Promise<void> => store.recordRunDelta(deltaOf({ ...keysOf(sample), ...over }), sample);

/** Writes a feedback on the run of `sample` with it; `over` changes any field of the delta. */
export const recordFeedbackSample = (
  store: ReflectionRollupRepository,
  sample: ReflectionAnomalySample,
  over: Partial<ReflectionFeedbackDelta> = {},
): Promise<void> => store.recordFeedbackDelta(feedbackOf({ ...keysOf(sample), ...over }), sample);
