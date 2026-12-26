import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `root-queue-workers` (split from `root-queue`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/queued-unreadable.test.ts",
      "tests/app/root-leftovers.test.ts",
      "tests/app/root-skips.test.ts",
      "tests/app/root-start-slow-store.test.ts",
      "tests/app/root-worker-corners.test.ts",
      "tests/app/root-worker-start-failed.test.ts",
      "tests/app/root-worker-start.test.ts",
      "tests/app/root-worker-undecodable.test.ts",
      "tests/app/root-workers-units.test.ts",
      "tests/resume/enqueue-build-gate.test.ts",
    ],
  },
});
