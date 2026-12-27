import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the `$0` path fuzzer (#1623, shard `fuzz` of `stryker.config.mjs`): the seeded generator and
 * the `@Dto` values, the paths explored on the shop fixture, their sabotages and the undo checks. One process.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/testing/fuzz/dto-generator.test.ts",
      "tests/testing/fuzz/dto-regex.test.ts",
      "tests/testing/fuzz/dto-values.test.ts",
      "tests/testing/fuzz/fuzz-errors.test.ts",
      "tests/testing/fuzz/fuzz-files.test.ts",
      "tests/testing/fuzz/fuzz-joins.test.ts",
      "tests/testing/fuzz/fuzz-one-path.test.ts",
      "tests/testing/fuzz/refused-files.test.ts",
      "tests/testing/fuzz/fuzz-summary.test.ts",
      "tests/testing/test-summary.test.ts",
      "tests/testing/workflow-proofs.test.ts",
      "tests/testing/detached-application.test.ts",
      "tests/testing/detached-reach.test.ts",
      "tests/testing/fuzz/fuzz-workflow-paths.test.ts",
      "tests/testing/fuzz/path-checks.test.ts",
      "tests/testing/fuzz/path-director.test.ts",
      "tests/testing/fuzz/path-units.test.ts",
    ],
  },
});
