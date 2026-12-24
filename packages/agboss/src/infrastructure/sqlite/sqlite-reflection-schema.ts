/**
 * The reflection rollup tables (#1664): the hourly buckets — the primary key carries the bucket's
 * width, the experiment slice and the shadow flag, so neither a changed window nor a canary's runs merge into a row, and the counters are
 * one JSON text the store adds to in a transaction — the runs already counted, and the bounded anomaly reservoir. Pure additions
 * to a file an older build opens: `CREATE … IF NOT EXISTS`, no stamp change.
 */
export const REFLECTION_SCHEMA = `CREATE TABLE IF NOT EXISTS agboss_reflection_rollups (
  tenant_id TEXT NOT NULL, bucket_start_ms INTEGER NOT NULL, bucket_width_ms INTEGER NOT NULL,
  workflow TEXT NOT NULL, build_id TEXT NOT NULL, profile TEXT NOT NULL, experiment_id TEXT NOT NULL,
  variant_id TEXT NOT NULL, is_shadow INTEGER NOT NULL,
  metrics TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, bucket_start_ms, bucket_width_ms, workflow, build_id, profile, experiment_id,
    variant_id, is_shadow));
CREATE INDEX IF NOT EXISTS agboss_reflection_rollups_expiry ON agboss_reflection_rollups (expires_at);
CREATE TABLE IF NOT EXISTS agboss_reflection_counted_runs (
  tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, run_phase TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, execution_id, run_phase));
CREATE INDEX IF NOT EXISTS agboss_reflection_counted_runs_expiry ON agboss_reflection_counted_runs (expires_at);
CREATE TABLE IF NOT EXISTS agboss_reflection_anomalies (
  tenant_id TEXT NOT NULL, anomaly_id TEXT NOT NULL, execution_id TEXT NOT NULL,
  thread_id TEXT NOT NULL, owner_id TEXT, workflow TEXT NOT NULL, build_id TEXT NOT NULL,
  profile TEXT NOT NULL, experiment_id TEXT, variant_id TEXT,
  is_shadow INTEGER NOT NULL DEFAULT 0, bucket_kind TEXT NOT NULL,
  recorded_at INTEGER NOT NULL, primary_node TEXT, error_code TEXT, spin_pattern TEXT,
  spend_micros INTEGER NOT NULL, duration_ms INTEGER NOT NULL, structural_summary TEXT NOT NULL,
  masked_preview TEXT, expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, anomaly_id));
CREATE INDEX IF NOT EXISTS agboss_reflection_anomalies_ring
  ON agboss_reflection_anomalies (tenant_id, workflow, bucket_kind, is_shadow, recorded_at DESC);
CREATE INDEX IF NOT EXISTS agboss_reflection_anomalies_execution
  ON agboss_reflection_anomalies (tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS agboss_reflection_anomalies_expiry ON agboss_reflection_anomalies (expires_at);`;
