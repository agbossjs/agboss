/**
 * The `steer` shard (#1529): an operator's directive to a paused or running execution — the fence row's rules
 * (what refuses a steer, the claim by a call key, the clear by id) on the in-memory and SQLite stores, the
 * execution history's merge, the seal at rest, the call's checks and recording, the delivery at the agent loop's
 * boundaries and the tree's end. A directive delivered to the wrong agent, twice, or after an erasure is a guarantee
 * broken: no mutant lives.
 */
export function steerShard() {
  return {
    configFile: "vitest.mutation-steer.config.ts",
    mutate: [
      "src/infrastructure/steer-rows.ts",
      "src/infrastructure/in-memory-steer.ts",
      "src/infrastructure/sqlite/sqlite-steer.ts",
      "src/app/steer-checks.ts",
      "src/app/steer-end.ts",
      "src/app/steer-report.ts",
      "src/app/steer-seal.ts",
      "src/app/steer-thread.ts",
      "src/graph/agent-loop/steer-consumed.ts",
      "src/graph/agent-loop/steer-delivery.ts",
    ],
  };
}
