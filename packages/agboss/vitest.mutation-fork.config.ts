import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a fork (#1621, shard `fork` of `stryker.config.mjs`): the visits a kept execution can be
 * forked from, the state right before one and the refusals. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fork/fork-rehydrate.test.ts",
      "tests/app/fork/fork-checkpoints.test.ts",
      "tests/app/fork/fork-app.test.ts",
      "tests/app/fork/fork-tenant.test.ts",
      "tests/app/fork/fork-safety.test.ts",
      "tests/app/fork/fork-surrogates.test.ts",
    ],
  },
});
