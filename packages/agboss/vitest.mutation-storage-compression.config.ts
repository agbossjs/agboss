import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the payload codec of a checkpoint (#1661, shard `storage-compression` of `stryker.config.mjs`): the envelope,
 * the built-in and custom codecs, the bound on what a payload may expand to, and the sealing and compressing checkpointers. One process, no pods.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/storage/payload-compression.test.ts"],
  },
});
