import type {
  LatencyBuckets,
  NodeRollupMetrics,
  ReflectionBucketDelta,
  ReflectionBucketKey,
  ReflectionBucketMetrics,
  ReflectionFeedbackDelta,
  ReflectionRollupBucket,
} from "./reflection-rollup-types.js";

/** The pure arithmetic every rollup store shares: adding deltas, ordering, the ring (#1664). */

const NO_LATENCY: LatencyBuckets = [0, 0, 0, 0, 0, 0, 0, 0, 0];

/** A bucket that has counted nothing. */
export const NO_METRICS: ReflectionBucketMetrics = {
  totalRuns: 0,
  succeededRuns: 0,
  failedRuns: 0,
  cancelledRuns: 0,
  heldRuns: 0,
  toolSpinRuns: 0,
  cycleSaturatedRuns: 0,
  guardrailBlockedRuns: 0,
  feedbackPositive: 0,
  feedbackNegative: 0,
  judgePassedRuns: 0,
  judgeFailedRuns: 0,
  judgeHumanDisagreements: 0,
  totalInputTokens: 0,
  totalCachedInputTokens: 0,
  totalOutputTokens: 0,
  totalSpendMicros: 0,
  durationBuckets: NO_LATENCY,
  queueWaitBuckets: NO_LATENCY,
  pausesOpened: 0,
  pausesClosed: 0,
  stalledPauseRuns: 0,
  nodes: {},
  errorCodeCounts: {},
};

/** A node that has counted nothing. */
export const NO_NODE: NodeRollupMetrics = {
  visits: 0,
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
  latencyBuckets: NO_LATENCY,
};

/** `left + right`, never beyond the largest whole number a reader holds exactly. */
const added = (left: number, right: number): number =>
  Math.min(left + right, Number.MAX_SAFE_INTEGER);

const addedLatency = (left: LatencyBuckets, right: LatencyBuckets): LatencyBuckets => [
  added(left[0], right[0]),
  added(left[1], right[1]),
  added(left[2], right[2]),
  added(left[3], right[3]),
  added(left[4], right[4]),
  added(left[5], right[5]),
  added(left[6], right[6]),
  added(left[7], right[7]),
  added(left[8], right[8]),
];

export const addedNode = (
  left: NodeRollupMetrics,
  right: NodeRollupMetrics,
): NodeRollupMetrics => ({
  visits: added(left.visits, right.visits),
  errors: added(left.errors, right.errors),
  judgeRetries: added(left.judgeRetries, right.judgeRetries),
  judgeFailures: added(left.judgeFailures, right.judgeFailures),
  maxVisitsHits: added(left.maxVisitsHits, right.maxVisitsHits),
  toolSpins: added(left.toolSpins, right.toolSpins),
  guardrailBlocks: added(left.guardrailBlocks, right.guardrailBlocks),
  pauseOpened: added(left.pauseOpened, right.pauseOpened),
  pauseExpiredOrAbandoned: added(left.pauseExpiredOrAbandoned, right.pauseExpiredOrAbandoned),
  toolApprovalsDeclinedOrEdited: added(
    left.toolApprovalsDeclinedOrEdited,
    right.toolApprovalsDeclinedOrEdited,
  ),
  inputTokens: added(left.inputTokens, right.inputTokens),
  cachedInputTokens: added(left.cachedInputTokens, right.cachedInputTokens),
  outputTokens: added(left.outputTokens, right.outputTokens),
  spendMicros: added(left.spendMicros, right.spendMicros),
  latencyBuckets: addedLatency(left.latencyBuckets, right.latencyBuckets),
});

/** The names a bucket keeps of its nodes, and of its error codes; what a name beyond them adds to. */
const NAMES_PER_BUCKET = 200;
const OTHER_NAME = "other";

/** The name `name` is counted by: its own while there is room, `other` once 200 others are kept. */
const countedName = (sum: ReadonlyMap<string, unknown>, name: string): string =>
  sum.has(name) || sum.size - Number(sum.has(OTHER_NAME)) < NAMES_PER_BUCKET ? name : OTHER_NAME;

/**
 * `left` with `right`'s entries added by name (an entry only one has is kept as it is), at most 200 names and `other`: a name made
 * per run cannot grow a bucket without end. Built through a `Map`, so a name like `__proto__` is an entry like any other, never
 * the object's prototype.
 */
export function addedByName<TValue>(
  left: Readonly<Record<string, TValue>>,
  right: Readonly<Record<string, TValue>>,
  add: (one: TValue, other: TValue) => TValue,
): Record<string, TValue> {
  const sum = new Map(Object.entries(left));
  for (const [given, value] of Object.entries(right)) {
    const name = countedName(sum, given);
    const kept = sum.get(name);
    sum.set(name, kept === undefined ? value : add(kept, value));
  }
  return Object.fromEntries(sum);
}

/** `delta` added to what a bucket already counted. */
export function addedMetrics(
  kept: ReflectionBucketMetrics,
  delta: ReflectionBucketMetrics,
): ReflectionBucketMetrics {
  return {
    totalRuns: added(kept.totalRuns, delta.totalRuns),
    succeededRuns: added(kept.succeededRuns, delta.succeededRuns),
    failedRuns: added(kept.failedRuns, delta.failedRuns),
    cancelledRuns: added(kept.cancelledRuns, delta.cancelledRuns),
    heldRuns: added(kept.heldRuns, delta.heldRuns),
    toolSpinRuns: added(kept.toolSpinRuns, delta.toolSpinRuns),
    cycleSaturatedRuns: added(kept.cycleSaturatedRuns, delta.cycleSaturatedRuns),
    guardrailBlockedRuns: added(kept.guardrailBlockedRuns, delta.guardrailBlockedRuns),
    feedbackPositive: added(kept.feedbackPositive, delta.feedbackPositive),
    feedbackNegative: added(kept.feedbackNegative, delta.feedbackNegative),
    judgePassedRuns: added(kept.judgePassedRuns, delta.judgePassedRuns),
    judgeFailedRuns: added(kept.judgeFailedRuns, delta.judgeFailedRuns),
    judgeHumanDisagreements: added(kept.judgeHumanDisagreements, delta.judgeHumanDisagreements),
    totalInputTokens: added(kept.totalInputTokens, delta.totalInputTokens),
    totalCachedInputTokens: added(kept.totalCachedInputTokens, delta.totalCachedInputTokens),
    totalOutputTokens: added(kept.totalOutputTokens, delta.totalOutputTokens),
    totalSpendMicros: added(kept.totalSpendMicros, delta.totalSpendMicros),
    durationBuckets: addedLatency(kept.durationBuckets, delta.durationBuckets),
    queueWaitBuckets: addedLatency(kept.queueWaitBuckets, delta.queueWaitBuckets),
    pausesOpened: added(kept.pausesOpened, delta.pausesOpened),
    pausesClosed: added(kept.pausesClosed, delta.pausesClosed),
    stalledPauseRuns: added(kept.stalledPauseRuns, delta.stalledPauseRuns),
    nodes: addedByName(kept.nodes, delta.nodes, addedNode),
    errorCodeCounts: addedByName(kept.errorCodeCounts, delta.errorCodeCounts, added),
  };
}

/** The counters a feedback adds: only its three. */
export const feedbackMetrics = (delta: ReflectionFeedbackDelta): ReflectionBucketMetrics => ({
  ...NO_METRICS,
  feedbackPositive: delta.feedbackPositive,
  feedbackNegative: delta.feedbackNegative,
  judgeHumanDisagreements: delta.judgeHumanDisagreements,
});

/** What a feedback adds, as the delta of its bucket. */
export const feedbackAsBucketDelta = (delta: ReflectionFeedbackDelta): ReflectionBucketDelta => ({
  ...keyOf(delta),
  rootExecutionId: delta.rootExecutionId,
  metrics: feedbackMetrics(delta),
  expiresAt: delta.expiresAt,
  anomalyReservoirPerBucket: delta.anomalyReservoirPerBucket,
});

/** Just the fields of a bucket's key. */
export const keyOf = (key: ReflectionBucketKey): ReflectionBucketKey => ({
  tenantId: key.tenantId,
  bucketStartMs: key.bucketStartMs,
  bucketWidthMs: key.bucketWidthMs,
  workflow: key.workflow,
  buildId: key.buildId,
  profile: key.profile,
  experimentId: key.experimentId,
  variantId: key.variantId,
  isShadowDryRun: key.isShadowDryRun,
});

/** The bucket a delta makes when none was kept. */
export const bucketOfDelta = (delta: ReflectionBucketDelta): ReflectionRollupBucket => ({
  ...keyOf(delta),
  ...addedMetrics(NO_METRICS, delta.metrics),
  expiresAt: delta.expiresAt,
});

/** `kept` with `delta` added: the later expiry stays. */
export const mergedBucket = (
  kept: ReflectionRollupBucket,
  delta: ReflectionBucketDelta,
): ReflectionRollupBucket => ({
  ...kept,
  ...addedMetrics(kept, delta.metrics),
  expiresAt:
    delta.expiresAt.getTime() > kept.expiresAt.getTime() ? delta.expiresAt : kept.expiresAt,
});
