import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
  ReflectionQueryFilter,
  ReflectionRollupBucket,
  ReflectionScope,
} from "./reflection-rollup-types.js";

/** The reads' selection rules, for the stores that filter in memory (#1664). */

/** Whether an experiment slice is the primary baseline: no experiment, not a shadow dry run. */
const isPrimary = (experimentId: string | undefined, isShadowDryRun: boolean): boolean =>
  (experimentId === undefined || experimentId === "") && !isShadowDryRun;

const inScope = (
  scope: ReflectionScope,
  experimentId: string | undefined,
  isShadowDryRun: boolean,
): boolean => {
  if (scope === "shadow-only") return isShadowDryRun;
  return scope === "include-canaries" ? !isShadowDryRun : isPrimary(experimentId, isShadowDryRun);
};

/** Whether every filter given equals the row's value; one left out selects every row. */
const allEqual = (
  pairs: readonly (readonly [filter: string | undefined, value: string | undefined])[],
): boolean => pairs.every(([filter, value]) => filter === undefined || filter === value);

/** Whether `filter` selects the bucket. */
export const selectsBucket = (
  filter: ReflectionQueryFilter,
  bucket: ReflectionRollupBucket,
): boolean =>
  allEqual([
    [filter.tenantId, bucket.tenantId],
    [filter.workflow, bucket.workflow],
    [filter.buildId, bucket.buildId],
    [filter.experimentId, bucket.experimentId],
    [filter.variantId, bucket.variantId],
  ]) &&
  (filter.sinceMs === undefined || bucket.bucketStartMs >= filter.sinceMs) &&
  (filter.untilMs === undefined || bucket.bucketStartMs < filter.untilMs) &&
  inScope(filter.scope, bucket.experimentId, bucket.isShadowDryRun);

/** Whether `filter` selects the sample. */
export const selectsAnomaly = (
  filter: ReflectionAnomalyFilter,
  sample: ReflectionAnomalySample,
): boolean =>
  allEqual([
    [filter.tenantId, sample.tenantId],
    [filter.workflow, sample.workflow],
    [filter.bucketKind, sample.bucketKind],
    [filter.experimentId, sample.experimentId ?? ""],
    [filter.variantId, sample.variantId ?? ""],
  ]) &&
  (filter.sinceMs === undefined || sample.recordedAt.getTime() >= filter.sinceMs) &&
  inScope(filter.scope ?? "primary", sample.experimentId, sample.isShadowDryRun === true);
