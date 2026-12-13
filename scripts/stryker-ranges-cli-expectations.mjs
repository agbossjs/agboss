/** The CLI shard `expectations` (#1550): the stats file read by its marker, the rows and the note printed under a worst case, `executions stats` and the opt-in p95 ratchets of an eval gate. */
export function expectationsShard() {
  return {
    configFile: "vitest.mutation-expectations.config.ts",
    mutate: [
      "src/cli/{check-expected,gates-percentile-policy,stats-input}.ts",
      "src/executions-stats.ts",
    ],
  };
}
