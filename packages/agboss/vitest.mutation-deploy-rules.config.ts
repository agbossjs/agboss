import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the deployment manifests and their rules (#1617, shard `deploy-rules` of `stryker.config.mjs`): the manifests of
 * the generator read back and checked, each rule at its edge. One process, no cluster.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/deploy/*.test.ts"],
  },
});
