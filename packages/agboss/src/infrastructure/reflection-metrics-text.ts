import { z } from "zod";
import { parsedStoredJson } from "../core/stored-json.js";
import { LATENCY_BOUNDS_MS } from "./reflection-rollup-merge.js";
import type { ReflectionBucketMetrics } from "./reflection-rollup-types.js";

/** The `metrics` of a rollup bucket as a store keeps them: one JSON text (#1664), read by one schema in every store. */

const count = z.number();
const latency = z.array(count).length(LATENCY_BOUNDS_MS.length + 1);
const Node = z.object({
  visits: count,
  errors: count,
  judgeRetries: count,
  judgeFailures: count,
  maxVisitsHits: count,
  toolSpins: count,
  guardrailBlocks: count,
  pauseOpened: count,
  pauseExpiredOrAbandoned: count,
  toolApprovalsDeclinedOrEdited: count,
  inputTokens: count,
  cachedInputTokens: count,
  outputTokens: count,
  spendMicros: count,
  latencyBuckets: latency,
});
const Metrics = z.object({
  totalRuns: count,
  succeededRuns: count,
  failedRuns: count,
  cancelledRuns: count,
  heldRuns: count,
  toolSpinRuns: count,
  cycleSaturatedRuns: count,
  guardrailBlockedRuns: count,
  feedbackPositive: count,
  feedbackNegative: count,
  judgePassedRuns: count,
  judgeFailedRuns: count,
  judgeHumanDisagreements: count,
  totalInputTokens: count,
  totalCachedInputTokens: count,
  totalOutputTokens: count,
  totalSpendMicros: count,
  judgeCalls: count,
  judgeSpendMicros: count,
  judgeTokens: count,
  estimatedJudgeCalls: count,
  estimatedJudgeSpendMicros: count,
  estimatedJudgeTokens: count,
  durationBuckets: latency,
  queueWaitBuckets: latency,
  pausesOpened: count,
  pausesClosed: count,
  stalledPauseRuns: count,
  pauseCohortRuns: count,
  nodes: z.record(z.string(), Node),
  errorCodeCounts: z.record(z.string(), count),
});

/**
 * The counters a bucket's `metrics` text holds, checked: every counter is there and every histogram has a count per bucket. `ids`
 * name the row in the error of a text that is not.
 */
export const reflectionMetricsOfText = (
  text: string,
  ids: Readonly<Record<string, string>>,
): ReflectionBucketMetrics =>
  parsedStoredJson({ what: "reflection rollup bucket", text, ids, schema: Metrics });
