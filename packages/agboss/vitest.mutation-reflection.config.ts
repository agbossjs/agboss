import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the reflection rollups (#1664, shard `reflection` of `stryker.config.mjs`): the published store
 * contract on the in-memory and the SQLite store, and the pure merge. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/reflection-rollup*.test.ts",
      "tests/reflection/*.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
    ],
  },
});
