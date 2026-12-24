import { z } from "zod";
import { parsedStoredJson, readStoredRow } from "../../core/stored-json.js";
import type {
  ReflectionAnomalySample,
  ReflectionBucketDelta,
  ReflectionBucketMetrics,
  ReflectionRollupBucket,
} from "../reflection-rollup-types.js";

/** The rows of the reflection tables, as `SqliteReflectionRollupRepository` reads and writes them (#1664). */

const count = z.number();
const latency = z.tuple([count, count, count, count, count, count, count, count, count]);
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
  durationBuckets: latency,
  queueWaitBuckets: latency,
  pausesOpened: count,
  pausesClosed: count,
  stalledPauseRuns: count,
  nodes: z.record(z.string(), Node),
  errorCodeCounts: z.record(z.string(), count),
});

const BucketRow = z.object({
  tenant_id: z.string(),
  bucket_start_ms: z.number(),
  workflow: z.string(),
  build_id: z.string(),
  profile: z.string(),
  experiment_id: z.string(),
  variant_id: z.string(),
  is_shadow: z.number(),
  bucket_width_ms: z.number(),
  metrics: z.string(),
  expires_at: z.number(),
});

const SPIN = z.enum(["identical-calls", "ping-pong", "consecutive-errors"]);
const KIND = z.enum([
  "judge-human-disagreement",
  "negative-feedback",
  "tool-approval-intervention",
  "tool-spin",
  "cycle-saturation",
  "incident-or-abandoned-pause",
]);
const AnomalyRow = z.object({
  tenant_id: z.string(),
  anomaly_id: z.string(),
  execution_id: z.string(),
  thread_id: z.string(),
  owner_id: z.string().nullable(),
  workflow: z.string(),
  build_id: z.string(),
  profile: z.string(),
  experiment_id: z.string().nullable(),
  variant_id: z.string().nullable(),
  is_shadow: z.number(),
  bucket_kind: KIND,
  recorded_at: z.number(),
  primary_node: z.string().nullable(),
  error_code: z.string().nullable(),
  spin_pattern: SPIN.nullable(),
  spend_micros: z.number(),
  duration_ms: z.number(),
  structural_summary: z.string(),
  masked_preview: z.string().nullable(),
  expires_at: z.number(),
});

/** The counters a bucket's `metrics` text holds. */
export const metricsOfText = (text: string, ids: Record<string, string>): ReflectionBucketMetrics =>
  parsedStoredJson({ what: "reflection rollup bucket", text, ids, schema: Metrics });

/** A bucket row as the contract gives it back. */
export function bucketOfRow(row: unknown): ReflectionRollupBucket {
  const parsed = readStoredRow({ what: "reflection rollup bucket", row, schema: BucketRow });
  return {
    tenantId: parsed.tenant_id,
    bucketStartMs: parsed.bucket_start_ms,
    bucketWidthMs: parsed.bucket_width_ms,
    workflow: parsed.workflow,
    buildId: parsed.build_id,
    profile: parsed.profile,
    experimentId: parsed.experiment_id,
    variantId: parsed.variant_id,
    isShadowDryRun: parsed.is_shadow === 1,
    ...metricsOfText(parsed.metrics, { tenant: parsed.tenant_id, workflow: parsed.workflow }),
    expiresAt: new Date(parsed.expires_at),
  };
}

/** The key columns of a bucket, in the order of the table's primary key. */
export const bucketKeyColumns = (
  key: ReflectionBucketDelta | ReflectionRollupBucket,
): readonly (string | number)[] => [
  key.tenantId,
  key.bucketStartMs,
  key.bucketWidthMs,
  key.workflow,
  key.buildId,
  key.profile,
  key.experimentId,
  key.variantId,
  key.isShadowDryRun ? 1 : 0,
];

/** A sample row as the contract gives it back. */
export function anomalyOfRow(row: unknown): ReflectionAnomalySample {
  const parsed = readStoredRow({ what: "reflection anomaly sample", row, schema: AnomalyRow });
  return {
    tenantId: parsed.tenant_id,
    anomalyId: parsed.anomaly_id,
    executionId: parsed.execution_id,
    threadId: parsed.thread_id,
    ownerId: parsed.owner_id ?? undefined,
    workflow: parsed.workflow,
    buildId: parsed.build_id,
    profile: parsed.profile,
    experimentId: parsed.experiment_id ?? undefined,
    variantId: parsed.variant_id ?? undefined,
    isShadowDryRun: parsed.is_shadow === 1,
    bucketKind: parsed.bucket_kind,
    recordedAt: new Date(parsed.recorded_at),
    primaryNode: parsed.primary_node ?? undefined,
    errorCode: parsed.error_code ?? undefined,
    spinPattern: parsed.spin_pattern ?? undefined,
    spendMicros: parsed.spend_micros,
    durationMs: parsed.duration_ms,
    structuralSummaryJson: parsed.structural_summary,
    maskedPreviewPayload: parsed.masked_preview,
    expiresAt: new Date(parsed.expires_at),
  };
}

/** A sample's columns, in the order of `INSERT_ANOMALY`. */
export const anomalyColumns = (
  sample: ReflectionAnomalySample,
): readonly (string | number | null)[] => [
  sample.tenantId,
  sample.anomalyId,
  sample.executionId,
  sample.threadId,
  sample.ownerId ?? null,
  sample.workflow,
  sample.buildId,
  sample.profile,
  sample.experimentId ?? null,
  sample.variantId ?? null,
  sample.isShadowDryRun === true ? 1 : 0,
  sample.bucketKind,
  sample.recordedAt.getTime(),
  sample.primaryNode ?? null,
  sample.errorCode ?? null,
  sample.spinPattern ?? null,
  sample.spendMicros,
  sample.durationMs,
  sample.structuralSummaryJson,
  sample.maskedPreviewPayload,
  sample.expiresAt.getTime(),
];

/** Writes (or replaces: one id is one sample) a sample. */
export const INSERT_ANOMALY = `INSERT OR REPLACE INTO agboss_reflection_anomalies
  (tenant_id, anomaly_id, execution_id, thread_id, owner_id, workflow, build_id, profile, experiment_id,
   variant_id, is_shadow, bucket_kind, recorded_at, primary_node, error_code, spin_pattern, spend_micros, duration_ms,
   structural_summary, masked_preview, expires_at)
  VALUES (${Array.from({ length: 21 }, () => "?").join(", ")})`;
