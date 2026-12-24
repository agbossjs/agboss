// The mutation shards of the $0 proofs (#1623, #1625), apart from stryker.config.mjs, which holds the file-size limit.
/**
 * The path fuzzer: the seeded generator, the DTO values, the regex sampler, the path's orders and drivers, the edges it
 * reads, the undo checks, and the application a proof with no test runs on: a mutant no test kills is a search that passes
 * what it never explored.
 */
export function fuzzShard() {
  return {
    configFile: "vitest.mutation-fuzz.config.ts",
    mutate: [
      "src/testing/fuzz/*.ts",
      "src/testing/test-summary.ts",
      "src/testing/workflow-proofs.ts",
      "src/testing/detached-application.ts",
      "src/testing/detached-workflow.ts",
      "src/testing/proof-database.ts",
      "src/infrastructure/sqlite/sqlite-shared-memory.ts",
    ],
  };
}

/**
 * The crash-recovery helper: the seams it intercepts and counts, the gate that holds the primary, the takeover's
 * choreography and the invariants it checks: a mutant no test kills is a duplicate effect that passes.
 */
export function chaosShard() {
  return {
    configFile: "vitest.mutation-chaos.config.ts",
    mutate: ["src/testing/chaos/*.ts"],
  };
}
