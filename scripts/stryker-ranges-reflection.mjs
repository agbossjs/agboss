/** The `reflection-rollup` shard (split from `reflection`). */
export function reflectionRollupShard() {
  return {
    configFile: "vitest.mutation-reflection-rollup.config.ts",
    mutate: [
      "src/reflection/histogram.ts",
      "src/reflection/names.ts",
      "src/reflection/bucket-key.ts",
      "src/reflection/node-metrics.ts",
      "src/reflection/anomaly-sample.ts",
      "src/reflection/preview-seal.ts",
      "src/reflection/run-delta.ts",
      "src/reflection/feedback-delta.ts",
      "src/reflection/recorder.ts",
      "src/reflection/repeat-ended.ts",
      "src/reflection/verdicts.ts",
      "src/reflection/summary.ts",
      "src/reflection/record-facts.ts",
      "src/infrastructure/reflection-metrics-text.ts",
    ],
  };
}

/** The `reflection-policy` shard (split from `reflection`, #1609: policy, service, instance). */
export function reflectionPolicyShard() {
  return {
    configFile: "vitest.mutation-reflection-policy.config.ts",
    mutate: [
      "src/reflection/service.ts",
      "src/reflection/policy.ts",
      "src/application/instance-reflection.ts",
    ],
  };
}

/** The `reflection-hotspots` shard (split from `reflection-policy`, #1609). */
export function reflectionHotspotsShard() {
  return {
    configFile: "vitest.mutation-reflection-hotspots.config.ts",
    mutate: ["src/reflection/hotspot-rules.ts", "src/reflection/hotspot-advice.ts"],
  };
}

/** The `reflection-reads` shard (split from `reflection-policy`, #1609). */
export function reflectionReadsShard() {
  return {
    configFile: "vitest.mutation-reflection-reads.config.ts",
    mutate: ["src/reflection/service-reads.ts", "src/reflection/hotspot-detector.ts"],
  };
}

/** The `reflection-scoring` shard (split from `reflection`). */
export function reflectionScoringShard() {
  return {
    configFile: "vitest.mutation-reflection-scoring.config.ts",
    mutate: [
      "src/reflection/scoring.ts",
      "src/reflection/score-request.ts",
      "src/reflection/score-pair.ts",
      "src/reflection/score-sample.ts",
      "src/reflection/score-turn.ts",
      "src/reflection/score-lease.ts",
      "src/reflection/score-spend.ts",
      "src/application/instance-scoring.ts",
    ],
  };
}

/** The `reflection-hooks` shard (split from `reflection`). */
export function reflectionHooksShard() {
  return {
    configFile: "vitest.mutation-reflection-hooks.config.ts",
    mutate: [
      "src/reflection/live-judges.ts",
      "src/reflection/judge-certificate.ts",
      "src/reflection/certificate-check.ts",
      "src/reflection/certify.ts",
      "src/application/instance-certificates.ts",
      "src/reflection/run-pauses.ts",
      "src/reflection/pause-events.ts",
      "src/application/pause-reflection.ts",
      "src/application/pause-stalled-look.ts",
      "src/app/reflection-hook.ts",
      "src/app/reflection-preview.ts",
      "src/app/ended-run-observers.ts",
      "src/app/run-pauses.ts",
      "src/flow/runtime/approval-correction.ts",
    ],
  };
}

/** The `reflection-checks` shard (split from `reflection`). */
export function reflectionChecksShard() {
  return {
    configFile: "vitest.mutation-reflection-checks.config.ts",
    mutate: [
      "src/infrastructure/reflection-rollup-check.ts",
      "src/infrastructure/reflection-rollup-merge.ts",
      "src/infrastructure/reflection-rollup-order.ts",
      "src/infrastructure/reflection-rollup-filter.ts",
      "src/infrastructure/reflection-score-request-check.ts",
      "src/infrastructure/reflection-score-claims.ts",
    ],
  };
}

/** The `reflection-memory` shard (split from `reflection`). */
export function reflectionMemoryShard() {
  return {
    configFile: "vitest.mutation-reflection-memory.config.ts",
    mutate: [
      "src/infrastructure/in-memory-reflection-rollup.repository.ts",
      "src/infrastructure/in-memory-reflection-store.ts",
      "src/infrastructure/in-memory-reflection-scores.ts",
      "src/infrastructure/in-memory-reflection-score-requests.ts",
    ],
  };
}

/** The `reflection-sqlite` shard (split from `reflection`). */
export function reflectionSqliteShard() {
  return {
    configFile: "vitest.mutation-reflection-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-reflection-rollup.repository.ts",
      "src/infrastructure/sqlite/sqlite-reflection-store.ts",
      "src/infrastructure/sqlite/sqlite-reflection-queries.ts",
      "src/infrastructure/sqlite/sqlite-reflection-rows.ts",
      "src/infrastructure/sqlite/sqlite-reflection-scores.ts",
      "src/infrastructure/sqlite/sqlite-reflection-score-requests.ts",
      "src/infrastructure/sqlite/sqlite-reflection-writes.ts",
    ],
  };
}
