import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the expected cost and latency of a start (#1550, shard `expectations` of `stryker.config.mjs`): the
 * tree summary, the percentiles and their thresholds, the rows, the soft limits, the window and the histograms. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/describe/expected-bounds.test.ts",
      "tests/application/soft-limits.test.ts",
      "tests/app/soft-limits.test.ts",
      "tests/metrics/execution-figures.test.ts",
      "tests/metrics/execution-figures-units.test.ts",
      "tests/app/ended-expectations.test.ts",
    ],
  },
});
