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
): boolean => scope === "all" || isPrimary(experimentId, isShadowDryRun);

/** Whether `filter` selects the bucket. */
export const selectsBucket = (
  filter: ReflectionQueryFilter,
  bucket: ReflectionRollupBucket,
): boolean =>
  (filter.tenantId === undefined || filter.tenantId === bucket.tenantId) &&
  (filter.sinceMs === undefined || bucket.bucketStartMs >= filter.sinceMs) &&
  (filter.untilMs === undefined || bucket.bucketStartMs < filter.untilMs) &&
  (filter.workflow === undefined || filter.workflow === bucket.workflow) &&
  (filter.buildId === undefined || filter.buildId === bucket.buildId) &&
  (filter.experimentId === undefined || filter.experimentId === bucket.experimentId) &&
  (filter.variantId === undefined || filter.variantId === bucket.variantId) &&
  inScope(filter.scope, bucket.experimentId, bucket.isShadowDryRun);

/** Whether `filter` selects the sample. */
export const selectsAnomaly = (
  filter: ReflectionAnomalyFilter,
  sample: ReflectionAnomalySample,
): boolean =>
  filter.tenantId === sample.tenantId &&
  (filter.workflow === undefined || filter.workflow === sample.workflow) &&
  (filter.bucketKind === undefined || filter.bucketKind === sample.bucketKind) &&
  (filter.sinceMs === undefined || sample.recordedAt.getTime() >= filter.sinceMs) &&
  inScope(filter.scope, sample.experimentId, false);
