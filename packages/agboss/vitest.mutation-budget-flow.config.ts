import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the flow's visits and launches against the budgets (#1366, shard `budget-flow` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/budgets/**/*.test.ts",
      "tests/flow/runtime/budget-flow-*.test.ts",
      // #1317: inside a runOnce the call is refused before anything is sent
      "tests/app/run-once-external-calls.test.ts",
    ],
  },
});
