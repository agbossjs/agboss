import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a fork (#1621, shard `fork` of `stryker.config.mjs`): the visits a kept execution can be
 * forked from, the state right before one, whose it is, the overrides, the kept answers, what is told of the source's
 * effects, its cap and the refusals. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/app/fork/*.test.ts"],
  },
});
