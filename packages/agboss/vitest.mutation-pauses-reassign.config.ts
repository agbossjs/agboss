import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `pauses-reassign` (split from `pauses`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/cancel-x-pause-expiry-units.test.ts",
      "tests/app/pause-expiry-reassign-units.test.ts",
      "tests/app/pause-expiry-units.test.ts",
      "tests/app/pause-extension.test.ts",
      "tests/app/pause-reassign-deadline-units.test.ts",
      "tests/app/pause-reassign-names-units.test.ts",
      "tests/app/pause-reassign-plan-units.test.ts",
      "tests/app/pause-reassignment-late.test.ts",
      "tests/app/pause-timeout-request-units.test.ts",
      "tests/app/pause-timeout-units.test.ts",
    ],
  },
});
