import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the decision feature sets (#1703, shard `features` of `stryker.config.mjs`): what a
 * feature's version and a set's are made of, a pick, the xor of `questions` and `features`, the answers kept with
 * their versions, the assembly check of a workflow's sets and a cassette's staleness per feature. One process.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/llm/feature-sets.test.ts",
      "tests/llm/feature-request.test.ts",
      "tests/llm/declared-gateway.test.ts",
      "tests/llm/score-level.test.ts",
      "tests/flow/runtime/feature-arbiter.test.ts",
      "tests/llm/feature-decide.test.ts",
      "tests/components/feature-sets-assembly.test.ts",
      "tests/testing/vcr-features.test.ts",
    ],
  },
});
