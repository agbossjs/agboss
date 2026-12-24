import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the cloud HTTP adapter (#1617, shard `http-adapter` of `stryker.config.mjs`): the probes, the
 * mounts and their paths, the webhooks, the drain, the fetch bridge, a real application's endpoints and the server on a
 * socket. One process, no pods.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/http/app-*.test.ts"],
  },
});
