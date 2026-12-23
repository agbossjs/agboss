import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import { pingOf, registerContract } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { reflectionAnomalyCases } from "./reflection-rollup-anomaly.cases.js";
import { reflectionBucketCases } from "./reflection-rollup-bucket.cases.js";
import { reflectionExpiryCases } from "./reflection-rollup-expiry.cases.js";
import { reflectionQueryCases } from "./reflection-rollup-query.cases.js";
import { reflectionRefusedCases } from "./reflection-rollup-refused.cases.js";

/**
 * `ReflectionRollupRepository` (#1664): a delta adds to its bucket without losing a concurrent one;
 * the width, the experiment slice and the shadow flag key a bucket; what is no delta is refused, nothing written; a read selects by tenant, time, workflow,
 * build and slice, the primary scope leaving out canaries and shadow runs; each anomaly ring holds
 * its newest `anomalyReservoirPerBucket` samples; the expiry sweep removes what ran out, to its limit.
 */
export function reflectionRollupContract(target: ContractTarget<ReflectionRollupRepository>): void {
  registerContract(
    "Reflection rollup contract",
    target,
    [
      { title: "buckets", cases: reflectionBucketCases() },
      { title: "reads", cases: reflectionQueryCases() },
      { title: "the anomaly reservoir", cases: reflectionAnomalyCases() },
      { title: "expiry", cases: reflectionExpiryCases() },
      { title: "refused writes", cases: reflectionRefusedCases() },
    ],
    pingOf,
  );
}
