import type { ReflectionAnomalySample, ReflectionRollupBucket } from "./reflection-rollup-types.js";

/** The order of a rollup store's reads and of an anomaly ring's trim (#1664). */

/** One bucket's place in a read: its start, its tenant, its width, then its names. */
export function compareBuckets(
  left: ReflectionRollupBucket,
  right: ReflectionRollupBucket,
): number {
  return (
    left.bucketStartMs - right.bucketStartMs ||
    byText(left.tenantId, right.tenantId) ||
    left.bucketWidthMs - right.bucketWidthMs ||
    byText(left.workflow, right.workflow) ||
    byText(left.buildId, right.buildId) ||
    byText(left.profile, right.profile) ||
    byText(left.experimentId, right.experimentId) ||
    byText(left.variantId, right.variantId) ||
    Number(left.isShadowDryRun) - Number(right.isShadowDryRun)
  );
}

/** Two texts as a store compares them: by their UTF-8 bytes. */
export const byText = (left: string, right: string): number =>
  Buffer.compare(Buffer.from(left), Buffer.from(right));

/** A sample's place in a read: newest first, an id breaking a tie. */
export const newestFirst = (
  left: ReflectionAnomalySample,
  right: ReflectionAnomalySample,
): number =>
  right.recordedAt.getTime() - left.recordedAt.getTime() || byText(right.anomalyId, left.anomalyId);

/** The ids of a ring's samples to delete so only the newest `size` stay. */
export function surplusOf(
  ring: readonly ReflectionAnomalySample[],
  size: number,
): readonly string[] {
  return [...ring]
    .sort(newestFirst)
    .slice(size)
    .map((sample) => sample.anomalyId);
}
