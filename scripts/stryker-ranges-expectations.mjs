// The shard of the expected cost and latency of a start (#1550): a percentile below its sample count shown as a number, a
// failed run that lowers a p50, a pause wait counted twice, a run held to a p99 it has no 100 samples for, a build's
// samples read as another's: each is a figure a capacity plan or a soft limit trusts. A mutant no test kills is a lie in
// advice that is never a hard bound — and so must not be a lie unseen.

/**
 * The `expectations` shard (#1550): the tree summary and its pause union, the percentiles of a start by build and profile, the
 * rows beside the worst case, the stats file, the soft limits and the window an instance keeps, the instance's histograms.
 */
export function expectationsShard() {
  return {
    configFile: "vitest.mutation-expectations.config.ts",
    mutate: [
      "src/app/tree-summary.ts",
      "src/app/ended-expectations.ts",
      "src/describe/expected-bounds.ts",
      "src/describe/expected-report.ts",
      "src/describe/expected-snapshot.ts",
      "src/application/soft-limits.ts",
      "src/application/expectation-reservoir.ts",
      "src/metrics/execution-figures.ts",
    ],
  };
}
