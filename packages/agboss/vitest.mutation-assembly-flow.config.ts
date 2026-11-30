import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a flow's step and concurrency limits (#1356, shard `assembly-flow` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts"],
    include: [
      "tests/flow/limit-values.test.ts",
      "tests/flow/analyse/*.test.ts",
      "tests/config/workflow-limits-shelf.test.ts",
      "tests/units/timer-caps.test.ts",
      "tests/graph/count-limit.test.ts",
    ],
  },
});
