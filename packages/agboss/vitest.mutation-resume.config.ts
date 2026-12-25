import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the resume files (#1465, shard `resume` of `stryker.config.mjs`): the relation over two
 * snapshots, every channel, the build store, and an application deployed over a durable store. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/resume/*.test.ts",
      "tests/core/order.test.ts",
      // #1925: where a resume asks about its build, on both sides of the recorded answer
      "tests/app/resume-build-gate.test.ts",
      "tests/app/resume-across-deployments.test.ts",
    ],
  },
});
