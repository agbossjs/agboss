import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a flow's step and concurrency limits (#1356, shard `assembly-flow` of `stryker.config.mjs`). One process, no pods.
 * Two thirds of the mutants are static, and each of those runs every test file here: only the tests of the mutated files are
 * listed. With all the assembly's tests (170 files) a cold run took more than the 4 h of its CI job (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/analyse/{steps,steps-direct,mutation-1356-assembly-flow-steps,launches,children}.test.ts",
      "tests/flow/analyse/{bounded-steps,concurrency,count-limits,worst-bounds,worst-case-*}.test.ts",
      "tests/flow/analyse/{limit-handler-*,limit-handlers,limit-handlers-direct}.test.ts",
      "tests/flow/analyse/{recursion,recursion-*,history-ttl}.test.ts",
      "tests/flow/limit-values.test.ts",
      "tests/application/history-ttl.test.ts",
      // the limits a profile leaves read by the rules: the overlay's carrier, field by field
      "tests/config/workflow-limits-shelf.test.ts",
    ],
  },
});
