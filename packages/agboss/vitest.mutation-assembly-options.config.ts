import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the option lists of the decorators and the rule that refuses an option a decorator does not take (#1356, shard `assembly-options` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts"],
    include: ["tests/application/*.test.ts", "tests/components/*.test.ts"],
  },
});
