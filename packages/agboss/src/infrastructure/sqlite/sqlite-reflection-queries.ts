import type {
  ReflectionAnomalyFilter,
  ReflectionQueryFilter,
  ReflectionScope,
} from "../reflection-rollup-types.js";
import { CONTROL_VARIANT } from "../reflection-rollup-filter.js";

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

/** What a scope leaves in, `outsideExperiments` being the table's text for a row of no experiment; an experiment's control is ordinary traffic. */
function scoped(
  where: ReflectionWhere,
  scope: ReflectionScope,
  outsideExperiments: string,
): ReflectionWhere {
  const shadow = `is_shadow = ${scope === "shadow-only" ? "1" : "0"}`;
  const canaries =
    scope === "primary" ? ` AND (${outsideExperiments} OR variant_id = '${CONTROL_VARIANT}')` : "";
  return { ...where, sql: `${where.sql} AND ${shadow}${canaries}` };
}

/** The buckets a filter selects. */
export const bucketWhere = (filter: ReflectionQueryFilter): ReflectionWhere =>
  scoped(
    joined([
      when(filter.tenantId, "tenant_id = ?"),
      when(filter.sinceMs, "bucket_start_ms >= ?"),
      when(filter.untilMs, "bucket_start_ms < ?"),
      when(filter.workflow, "workflow = ?"),
      when(filter.buildId, "build_id = ?"),
      when(filter.experimentId, "experiment_id = ?"),
      when(filter.variantId, "variant_id = ?"),
    ]),
    filter.scope,
    "experiment_id = ''",
  );

/** The samples a filter selects. */
export const anomalyWhere = (filter: ReflectionAnomalyFilter): ReflectionWhere =>
  scoped(
    joined([
      ["tenant_id = ?", filter.tenantId],
      when(filter.workflow, "workflow = ?"),
      when(filter.bucketKind, "bucket_kind = ?"),
      when(filter.experimentId, "COALESCE(experiment_id, '') = ?"),
      when(filter.variantId, "COALESCE(variant_id, '') = ?"),
      when(filter.sinceMs, "recorded_at >= ?"),
    ]),
    filter.scope ?? "primary",
    "experiment_id IS NULL OR experiment_id = ''",
  );
