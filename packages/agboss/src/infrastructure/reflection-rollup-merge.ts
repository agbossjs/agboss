import type {
  LatencyBuckets,
  NodeRollupMetrics,
  ReflectionBucketKey,
  ReflectionBucketMetrics,
  ReflectionFeedbackDelta,
  ReflectionRollupBucket,
  ReflectionRollupDelta,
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
  openPausedRuns: 0,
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

const addedLatency = (left: LatencyBuckets, right: LatencyBuckets): LatencyBuckets => [
  left[0] + right[0],
  left[1] + right[1],
  left[2] + right[2],
  left[3] + right[3],
  left[4] + right[4],
  left[5] + right[5],
  left[6] + right[6],
  left[7] + right[7],
  left[8] + right[8],
];

export const addedNode = (
  left: NodeRollupMetrics,
  right: NodeRollupMetrics,
): NodeRollupMetrics => ({
  visits: left.visits + right.visits,
  errors: left.errors + right.errors,
  judgeRetries: left.judgeRetries + right.judgeRetries,
  judgeFailures: left.judgeFailures + right.judgeFailures,
  maxVisitsHits: left.maxVisitsHits + right.maxVisitsHits,
  toolSpins: left.toolSpins + right.toolSpins,
  guardrailBlocks: left.guardrailBlocks + right.guardrailBlocks,
  pauseOpened: left.pauseOpened + right.pauseOpened,
  pauseExpiredOrAbandoned: left.pauseExpiredOrAbandoned + right.pauseExpiredOrAbandoned,
  toolApprovalsDeclinedOrEdited:
    left.toolApprovalsDeclinedOrEdited + right.toolApprovalsDeclinedOrEdited,
  inputTokens: left.inputTokens + right.inputTokens,
  cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  spendMicros: left.spendMicros + right.spendMicros,
  latencyBuckets: addedLatency(left.latencyBuckets, right.latencyBuckets),
});

/**
 * `left` with `right`'s entries added by name (an entry only one has is kept as it is). Built through a
 * `Map`, so a name like `__proto__` is an entry like any other, never the object's prototype.
 */
export function addedByName<TValue>(
  left: Readonly<Record<string, TValue>>,
  right: Readonly<Record<string, TValue>>,
  add: (one: TValue, other: TValue) => TValue,
): Record<string, TValue> {
  const sum = new Map(Object.entries(left));
  for (const [name, value] of Object.entries(right)) {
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
    totalRuns: kept.totalRuns + delta.totalRuns,
    succeededRuns: kept.succeededRuns + delta.succeededRuns,
    failedRuns: kept.failedRuns + delta.failedRuns,
    cancelledRuns: kept.cancelledRuns + delta.cancelledRuns,
    heldRuns: kept.heldRuns + delta.heldRuns,
    toolSpinRuns: kept.toolSpinRuns + delta.toolSpinRuns,
    cycleSaturatedRuns: kept.cycleSaturatedRuns + delta.cycleSaturatedRuns,
    guardrailBlockedRuns: kept.guardrailBlockedRuns + delta.guardrailBlockedRuns,
    feedbackPositive: kept.feedbackPositive + delta.feedbackPositive,
    feedbackNegative: kept.feedbackNegative + delta.feedbackNegative,
    judgePassedRuns: kept.judgePassedRuns + delta.judgePassedRuns,
    judgeFailedRuns: kept.judgeFailedRuns + delta.judgeFailedRuns,
    judgeHumanDisagreements: kept.judgeHumanDisagreements + delta.judgeHumanDisagreements,
    totalInputTokens: kept.totalInputTokens + delta.totalInputTokens,
    totalCachedInputTokens: kept.totalCachedInputTokens + delta.totalCachedInputTokens,
    totalOutputTokens: kept.totalOutputTokens + delta.totalOutputTokens,
    totalSpendMicros: kept.totalSpendMicros + delta.totalSpendMicros,
    durationBuckets: addedLatency(kept.durationBuckets, delta.durationBuckets),
    queueWaitBuckets: addedLatency(kept.queueWaitBuckets, delta.queueWaitBuckets),
    openPausedRuns: kept.openPausedRuns + delta.openPausedRuns,
    stalledPauseRuns: kept.stalledPauseRuns + delta.stalledPauseRuns,
    nodes: addedByName(kept.nodes, delta.nodes, addedNode),
    errorCodeCounts: addedByName(kept.errorCodeCounts, delta.errorCodeCounts, (a, b) => a + b),
  };
}

/** The counters a feedback adds: only its three. */
export const feedbackMetrics = (delta: ReflectionFeedbackDelta): ReflectionBucketMetrics => ({
  ...NO_METRICS,
  feedbackPositive: delta.feedbackPositive,
  feedbackNegative: delta.feedbackNegative,
  judgeHumanDisagreements: delta.judgeHumanDisagreements,
});

/** The delta a feedback is, as a run delta of no run. */
export const feedbackAsRunDelta = (delta: ReflectionFeedbackDelta): ReflectionRollupDelta => ({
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
export const bucketOfDelta = (delta: ReflectionRollupDelta): ReflectionRollupBucket => ({
  ...keyOf(delta),
  ...addedMetrics(NO_METRICS, delta.metrics),
  expiresAt: delta.expiresAt,
});

/** `kept` with `delta` added: the later expiry stays. */
export const mergedBucket = (
  kept: ReflectionRollupBucket,
  delta: ReflectionRollupDelta,
): ReflectionRollupBucket => ({
  ...kept,
  ...addedMetrics(kept, delta.metrics),
  expiresAt:
    delta.expiresAt.getTime() > kept.expiresAt.getTime() ? delta.expiresAt : kept.expiresAt,
});
