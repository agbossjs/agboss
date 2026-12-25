import { pingOf, registerContract } from "./define.js";
import { reflectionAnomalyCases } from "./reflection-rollup-anomaly.cases.js";
import { reflectionBoundCases } from "./reflection-rollup-bound.cases.js";
import { reflectionBucketCases } from "./reflection-rollup-bucket.cases.js";
import { reflectionExpiryCases } from "./reflection-rollup-expiry.cases.js";
import { reflectionOnceCases } from "./reflection-rollup-once.cases.js";
import { reflectionQueryCases } from "./reflection-rollup-query.cases.js";
import { reflectionRefusedCases } from "./reflection-rollup-refused.cases.js";
import { reflectionRequestCases } from "./reflection-rollup-request.cases.js";
import { reflectionRingCases } from "./reflection-rollup-ring.cases.js";
import { reflectionScoreCases } from "./reflection-rollup-score.cases.js";
import type { ReflectionRollupTarget } from "./reflection-rollup-target.js";

/**
 * `ReflectionRollupRepository` (#1664): a delta adds to its bucket without losing a concurrent one, a run delivered twice counts
 * once and a run of an erased tree not at all; counters are wider than 32 bits, and a bucket's names bounded;
 * the width, the experiment slice and the shadow flag key a bucket; what is no delta is refused, nothing written; a read selects by tenant, time, workflow,
 * build and slice, the primary scope counting an experiment's control and leaving out its variants and the shadow runs; each anomaly ring holds
 * its newest `anomalyReservoirPerBucket` samples; the expiry sweep removes what ran out, to its limit;
 * a run is claimed for a judge by one instance at a time, and only the holder of the claim settles it; a request sent again under its key is
 * answered with the report of the first.
 */
export function reflectionRollupContract(target: ReflectionRollupTarget): void {
  registerContract(
    "Reflection rollup contract",
    target,
    [
      { title: "buckets", cases: reflectionBucketCases() },
      { title: "exactly once", cases: reflectionOnceCases(target) },
      { title: "bounds", cases: reflectionBoundCases() },
      { title: "reads", cases: reflectionQueryCases() },
      { title: "the anomaly reservoir", cases: reflectionAnomalyCases() },
      { title: "the rings of the reservoir", cases: reflectionRingCases() },
      { title: "expiry", cases: reflectionExpiryCases() },
      { title: "the runs a judge scores", cases: reflectionScoreCases(target) },
      { title: "the keys a scoring is asked under", cases: reflectionRequestCases() },
      { title: "refused writes", cases: reflectionRefusedCases() },
    ],
    pingOf,
  );
}
