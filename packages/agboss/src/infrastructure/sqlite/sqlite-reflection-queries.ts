import type { ReflectionAnomalyFilter, ReflectionQueryFilter } from "../reflection-rollup-types.js";

/** The `WHERE` of a read of the reflection tables, built from its filter (#1664). */
export interface ReflectionWhere {
  readonly sql: string;
  readonly values: readonly (string | number)[];
}

/** `column = value` for the filters a read was given, joined. */
function joined(
  parts: readonly (readonly [string, string | number] | undefined)[],
): ReflectionWhere {
  const used = parts.flatMap((part) => (part === undefined ? [] : [part]));
  return {
    sql: used.length === 0 ? "1 = 1" : used.map(([sql]) => sql).join(" AND "),
    values: used.map(([, value]) => value),
  };
}

const when = <T>(
  value: T | undefined,
  sql: string,
  as: (kept: T) => string | number = (kept) => kept as string | number,
): readonly [string, string | number] | undefined =>
  value === undefined ? undefined : [sql, as(value)];

/** The buckets a filter selects. */
export function bucketWhere(filter: ReflectionQueryFilter): ReflectionWhere {
  const scoped = filter.scope === "primary" ? (["experiment_id = ?", ""] as const) : undefined;
  const base = joined([
    when(filter.tenantId, "tenant_id = ?"),
    when(filter.sinceMs, "bucket_start_ms >= ?"),
    when(filter.untilMs, "bucket_start_ms < ?"),
    when(filter.workflow, "workflow = ?"),
    when(filter.buildId, "build_id = ?"),
    when(filter.experimentId, "experiment_id = ?"),
    when(filter.variantId, "variant_id = ?"),
    scoped,
  ]);
  return filter.scope === "primary" ? { ...base, sql: `${base.sql} AND is_shadow = 0` } : base;
}

/** The samples a filter selects. */
export function anomalyWhere(filter: ReflectionAnomalyFilter): ReflectionWhere {
  const base = joined([
    ["tenant_id = ?", filter.tenantId],
    when(filter.workflow, "workflow = ?"),
    when(filter.bucketKind, "bucket_kind = ?"),
    when(filter.sinceMs, "recorded_at >= ?"),
  ]);
  return filter.scope === "primary"
    ? { ...base, sql: `${base.sql} AND (experiment_id IS NULL OR experiment_id = '')` }
    : base;
}
