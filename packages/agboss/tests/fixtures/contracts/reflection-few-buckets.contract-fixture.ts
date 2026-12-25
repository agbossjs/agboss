/** #1664: a rollup store that merges a histogram by index, still by the eight buckets and the last it knew before there were more. */
import type { ReflectionAnomalySample } from "../../../src/infrastructure/reflection-rollup.repository.js";
import type {
  LatencyBuckets,
  ReflectionRollupDelta,
} from "../../../src/infrastructure/reflection-rollup-types.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { reflectionRollupContract } from "../../../src/testing/contracts/index.js";
import { inMemoryReflection } from "../../infrastructure/contracts/reflection-targets.js";

const known = (counts: LatencyBuckets): LatencyBuckets =>
  counts.map((count, bucket) => (bucket < 8 || bucket === counts.length - 1 ? count : 0));

class FewBucketsRepository extends InMemoryReflectionRollupRepository {
  override recordRunDelta(
    delta: ReflectionRollupDelta,
    anomaly?: ReflectionAnomalySample,
  ): Promise<void> {
    const { metrics } = delta;
    const nodes = Object.fromEntries(
      Object.entries(metrics.nodes).map(([name, node]) => [
        name,
        { ...node, latencyBuckets: known(node.latencyBuckets) },
      ]),
    );
    const durationBuckets = known(metrics.durationBuckets);
    const queueWaitBuckets = known(metrics.queueWaitBuckets);
    return super.recordRunDelta(
      { ...delta, metrics: { ...metrics, durationBuckets, queueWaitBuckets, nodes } },
      anomaly,
    );
  }
}

reflectionRollupContract({
  ...inMemoryReflection(({ database }) => new FewBucketsRepository(database)),
  name: "nine buckets of seventeen",
});
