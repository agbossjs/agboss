import type { DatabaseSync } from "node:sqlite";
import { addedMetrics, NO_METRICS } from "../reflection-rollup-merge.js";
import type {
  ReflectionAnomalySample,
  ReflectionBucketDelta,
  ReflectionRollupDelta,
} from "../reflection-rollup-types.js";
import {
  anomalyColumns,
  bucketKeyColumns,
  bucketOfRow,
  INSERT_ANOMALY,
} from "./sqlite-reflection-rows.js";

/** What a delta writes in SQLite (#1664): each in the `BEGIN IMMEDIATE` transaction its caller holds, behind the erasure's fences. */

const BUCKET_KEY =
  "tenant_id = ? AND bucket_start_ms = ? AND bucket_width_ms = ? AND workflow = ? AND build_id = ? AND profile = ? AND experiment_id = ? AND variant_id = ? AND is_shadow = ?";

/** Whether the run was not counted in its phase yet; it is from this transaction on. */
export function isFirstCount(
  database: DatabaseSync,
  { tenantId, rootExecutionId, runPhase, countedUntil }: ReflectionRollupDelta,
): boolean {
  const { changes } = database
    .prepare(
      `INSERT INTO agboss_reflection_counted_runs (tenant_id, execution_id, run_phase, expires_at)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(tenantId, rootExecutionId, runPhase, countedUntil.getTime());
  return Number(changes) === 1;
}

/** Adds the delta to its bucket's counters. */
export function addDelta(database: DatabaseSync, delta: ReflectionBucketDelta): void {
  const key = bucketKeyColumns(delta);
  const row = database
    .prepare(`SELECT * FROM agboss_reflection_rollups WHERE ${BUCKET_KEY}`)
    .get(...key);
  const kept = row === undefined ? undefined : bucketOfRow(row);
  const expiresAt = Math.max(kept?.expiresAt.getTime() ?? 0, delta.expiresAt.getTime());
  database
    .prepare(
      `INSERT OR REPLACE INTO agboss_reflection_rollups
         (tenant_id, bucket_start_ms, bucket_width_ms, workflow, build_id, profile, experiment_id, variant_id, is_shadow,
          metrics, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(...key, JSON.stringify(addedMetrics(kept ?? NO_METRICS, delta.metrics)), expiresAt);
}

/** Writes the sample and deletes the oldest beyond `size` of its ring: its tenant, workflow, kind and slice. */
function keepSample(database: DatabaseSync, sample: ReflectionAnomalySample, size: number): void {
  database.prepare(INSERT_ANOMALY).run(...anomalyColumns(sample));
  database
    .prepare(
      `DELETE FROM agboss_reflection_anomalies WHERE tenant_id = ? AND anomaly_id IN
         (SELECT anomaly_id FROM agboss_reflection_anomalies
          WHERE tenant_id = ? AND workflow = ? AND bucket_kind = ?
            AND COALESCE(experiment_id, '') = ? AND COALESCE(variant_id, '') = ? AND is_shadow = ?
          ORDER BY recorded_at DESC, anomaly_id DESC LIMIT -1 OFFSET ?)`,
    )
    .run(
      sample.tenantId,
      ...[sample.tenantId, sample.workflow, sample.bucketKind],
      ...[
        sample.experimentId ?? "",
        sample.variantId ?? "",
        sample.isShadowDryRun === true ? 1 : 0,
      ],
      size,
    );
}

/** The delta into its bucket and the sample into its ring. */
export function writeDelta(
  database: DatabaseSync,
  delta: ReflectionBucketDelta,
  anomaly: ReflectionAnomalySample | undefined,
): void {
  addDelta(database, delta);
  if (anomaly !== undefined && delta.anomalyReservoirPerBucket > 0)
    keepSample(database, anomaly, delta.anomalyReservoirPerBucket);
}
