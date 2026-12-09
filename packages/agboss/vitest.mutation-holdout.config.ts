import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the holdout files (#1468, shard `holdout` of `stryker.config.mjs`): the reference and the set, the
 * signed chain and the sets and queries it replays, the budget and the gap, the protected-ref predicate, the one run of a suite
 * attacked, the filesystem store and the canary sweep. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/eval/holdout/*.test.ts"],
  },
});
