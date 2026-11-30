import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a provider's mode, the health check's timers, the storage assembly and the tenant gate (#1356, shard `assembly-infra` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts"],
    include: [
      "tests/models/{provider-*,cost}.test.ts",
      "tests/health/{rules,health-rules-direct}.test.ts",
      "tests/storage/*.test.ts",
      "tests/application/*.test.ts",
      "tests/app/tenant-required.test.ts",
    ],
  },
});
