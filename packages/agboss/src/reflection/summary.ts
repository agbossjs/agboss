import { addedMetrics, NO_METRICS } from "../infrastructure/reflection-rollup-merge.js";
import type {
  LatencyBuckets,
  NodeRollupMetrics,
  ReflectionBucketMetrics,
  ReflectionRollupBucket,
} from "../infrastructure/reflection-rollup-types.js";
import { percentileBoundMs } from "./histogram.js";

/** The summary of a window of buckets (#1664): totals, and per workflow its nodes with their latency percentiles. */

/** The p50 and p95 of a histogram, in ms: `null` in the open last bucket, absent when nothing was observed. */
export interface Percentiles {
  readonly p50?: number | null | undefined;
  readonly p95?: number | null | undefined;
}

/** A node's counters and its latency percentiles. */
export interface NodeSummary extends NodeRollupMetrics {
  readonly latencyMs: Percentiles;
}

/** One workflow's totals. */
export interface WorkflowSummary {
  readonly workflow: string;
  readonly totals: ReflectionBucketMetrics;
  readonly durationMs: Percentiles;
  readonly queueWaitMs: Percentiles;
  readonly nodes: Readonly<Record<string, NodeSummary>>;
}

const percentilesOf = (buckets: LatencyBuckets): Percentiles => {
  const p50 = percentileBoundMs(buckets, 0.5);
  const p95 = percentileBoundMs(buckets, 0.95);
  return { ...(p50 === undefined ? {} : { p50, p95 }) };
};

const totalOf = (buckets: readonly ReflectionRollupBucket[]): ReflectionBucketMetrics =>
  buckets.reduce<ReflectionBucketMetrics>((sum, bucket) => addedMetrics(sum, bucket), NO_METRICS);

/** `buckets` of one workflow as its summary. */
export function workflowSummaryOf(
  workflow: string,
  buckets: readonly ReflectionRollupBucket[],
): WorkflowSummary {
  const totals = totalOf(buckets);
  return {
    workflow,
    totals,
    durationMs: percentilesOf(totals.durationBuckets),
    queueWaitMs: percentilesOf(totals.queueWaitBuckets),
    nodes: Object.fromEntries(
      Object.entries(totals.nodes).map(([name, node]) => [
        name,
        { ...node, latencyMs: percentilesOf(node.latencyBuckets) },
      ]),
    ),
  };
}

/** The workflows of `buckets`, by name. */
export function workflowsOf(
  buckets: readonly ReflectionRollupBucket[],
): readonly WorkflowSummary[] {
  const by = new Map<string, ReflectionRollupBucket[]>();
  for (const bucket of buckets)
    by.set(bucket.workflow, [...(by.get(bucket.workflow) ?? []), bucket]);
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([workflow, kept]) => workflowSummaryOf(workflow, kept));
}

export { totalOf, percentilesOf };
