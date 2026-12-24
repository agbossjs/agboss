import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the crash-recovery helper (#1623, shard `chaos` of `stryker.config.mjs`): a takeover at every
 * `Idempotency` seam of the chaos shop, its sabotages and the closed failure on no seam. One process.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/testing/chaos/verify-crash-recovery.test.ts",
      "tests/testing/chaos/chaos-units.test.ts",
      "tests/testing/chaos/chaos-summary.test.ts",
      "tests/testing/chaos/scenario-path.test.ts",
      "tests/testing/chaos/workflow-recovery.test.ts",
      "tests/testing/chaos/workflow-recovery-files.test.ts",
    ],
  },
});
