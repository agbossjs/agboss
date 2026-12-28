import { CONTROL } from "../experiments/types.js";
import type {
  ReflectionAnomalyFilter,
  ReflectionAnomalySample,
  ReflectionQueryFilter,
  ReflectionRollupBucket,
  ReflectionScope,
} from "./reflection-rollup-types.js";

/** The reads' selection rules, for the stores that filter in memory (#1664). */

/** The slice a row belongs to. */
type Slice = Pick<ReflectionAnomalySample, "experimentId" | "variantId" | "isShadowDryRun">;

/** Whether a slice is the ordinary traffic of real users, which the primary scope counts: outside every experiment, or an experiment's control (#1665). */
const isOrdinary = ({ experimentId, variantId }: Slice): boolean =>
  experimentId === undefined || experimentId === "" || variantId === CONTROL;

const inScope = (scope: ReflectionScope, slice: Slice): boolean => {
  const isShadow = slice.isShadowDryRun === true;
  if (scope === "shadow-only") return isShadow;
  return !isShadow && (scope === "include-canaries" || isOrdinary(slice));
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
  inScope(filter.scope, bucket);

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
  // Stryker disable next-line StringLiteral: inScope treats any scope other than "shadow-only" and "include-canaries" identically to "primary"
  inScope(filter.scope ?? "primary", sample);
