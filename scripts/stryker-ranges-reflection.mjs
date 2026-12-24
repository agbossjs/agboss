/**
 * The `reflection` shard (#1664): the runtime reflection rollups — what a delta adds to its hourly bucket (counters, histograms,
 * nodes by name, error codes, the later expiry), the key that keeps a canary's and a shadow run's buckets apart, the reads'
 * scope and filters, the anomaly reservoir's ring (the newest kept, never more than its size) and the stores' rows. A delta
 * lost to a concurrent one, a canary merged into the control or a ring that overshoots is a guarantee broken: no mutant lives.
 */
export function reflectionShard() {
  return {
    configFile: "vitest.mutation-reflection.config.ts",
    mutate: [
      "src/reflection/histogram.ts",
      "src/reflection/names.ts",
      "src/reflection/bucket-key.ts",
      "src/reflection/node-metrics.ts",
      "src/reflection/anomaly-sample.ts",
      "src/reflection/run-delta.ts",
      "src/reflection/feedback-delta.ts",
      "src/reflection/recorder.ts",
      "src/reflection/repeat-ended.ts",
      "src/reflection/verdicts.ts",
      "src/reflection/summary.ts",
      "src/reflection/service{,-reads}.ts",
      "src/reflection/policy.ts",
      "src/reflection/hotspot-{detector,rules,advice}.ts",
      "src/reflection/record-facts.ts",
      "src/application/instance-reflection.ts",
      "src/reflection/run-pauses.ts",
      "src/app/{reflection-hook,ended-run-observers,run-pauses}.ts",
      "src/flow/runtime/approval-correction.ts",
      "src/infrastructure/reflection-rollup-check.ts",
      "src/infrastructure/reflection-rollup-merge.ts",
      "src/infrastructure/reflection-rollup-order.ts",
      "src/infrastructure/reflection-rollup-filter.ts",
      "src/infrastructure/in-memory-reflection-rollup.repository.ts",
      "src/infrastructure/sqlite/sqlite-reflection-rollup.repository.ts",
      "src/infrastructure/sqlite/sqlite-reflection-queries.ts",
      "src/infrastructure/sqlite/sqlite-reflection-rows.ts",
    ],
  };
}
