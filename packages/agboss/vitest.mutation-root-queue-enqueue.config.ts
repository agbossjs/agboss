import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `root-queue-enqueue` (split from `root-queue`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/cancel-queued-codec.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/enqueue-checks.test.ts",
      "tests/app/enqueue-ended.test.ts",
      "tests/app/enqueue-resume.test.ts",
      "tests/app/enqueue.test.ts",
      "tests/app/ingress-controls.test.ts",
      "tests/app/queued-unreadable.test.ts",
      "tests/app/resume-calls-units.test.ts",
      "tests/app/root-queue-payload.test.ts",
      "tests/app/root-worker-owner.test.ts",
      "tests/app/root-worker-seal.test.ts",
      "tests/app/root-worker-start-failed.test.ts",
      "tests/app/root-worker-start.test.ts",
      "tests/app/root-worker-undecodable.test.ts",
      "tests/app/root-workers-units.test.ts",
    ],
  },
});
