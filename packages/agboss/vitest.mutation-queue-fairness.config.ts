import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the tenants' share of the durable queues (#1616, shard `queue-fairness` of `stryker.config.mjs`):
 * the options and their rule, the profiles' fields. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/flow/analyse/queue-fairness-rules.test.ts"],
  },
});
