import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the manifest files (#1461, shard `manifest` of `stryker.config.mjs`): the format, the
 * hashes, the inventory, the attestation, the start check and the guard of a served snapshot. One process, no
 * sockets, no network.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/manifest/*.test.ts"],
  },
});
