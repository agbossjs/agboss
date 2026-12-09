import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the replay files (#863, shard `replay` of `stryker.config.mjs`): the manifest and its reasons, the
 * entry and its lookup under attack, the session, the run and judge verdicts through it, the manifests of a node and a judge.
 * One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/eval/replay/*.test.ts"],
  },
});
