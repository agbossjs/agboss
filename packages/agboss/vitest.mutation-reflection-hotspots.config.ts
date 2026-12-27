import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `reflection-hotspots` (split from `reflection-policy`, #1609). One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/application/instance-reflection.test.ts",
      "tests/application/pause-stalled-look.test.ts",
      "tests/infrastructure/reflection-erasure*.test.ts",
      "tests/infrastructure/reflection-rollup*.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
      "tests/reflection/*.test.ts",
    ],
  },
});
