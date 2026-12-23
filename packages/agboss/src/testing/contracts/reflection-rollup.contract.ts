import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import { pingOf, registerContract } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { REFLECTION_ANOMALY_CASES } from "./reflection-rollup-anomaly.cases.js";
import { REFLECTION_BUCKET_CASES } from "./reflection-rollup-bucket.cases.js";
import { REFLECTION_EXPIRY_CASES } from "./reflection-rollup-expiry.cases.js";
import { REFLECTION_QUERY_CASES } from "./reflection-rollup-query.cases.js";

/**
 * `ReflectionRollupRepository` (#1664): a delta adds to its bucket without losing a concurrent one;
 * the experiment slice and the shadow flag key a bucket; a read selects by tenant, time, workflow,
 * build and slice, the primary scope leaving out canaries and shadow runs; each anomaly ring holds
 * its newest `anomalyReservoirPerBucket` samples; the expiry sweep removes what ran out, to its limit.
 */
export function reflectionRollupContract(target: ContractTarget<ReflectionRollupRepository>): void {
  registerContract(
    "Reflection rollup contract",
    target,
    [
      { title: "buckets", cases: REFLECTION_BUCKET_CASES },
      { title: "reads", cases: REFLECTION_QUERY_CASES },
      { title: "the anomaly reservoir", cases: REFLECTION_ANOMALY_CASES },
      { title: "expiry", cases: REFLECTION_EXPIRY_CASES },
    ],
    pingOf,
  );
}
