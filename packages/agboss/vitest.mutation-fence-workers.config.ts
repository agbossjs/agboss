import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the queued children's workers and the lease and slots of a step (#1366, shard `fence-workers` of `stryker.config.mjs`).
 * One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fence-workers-units.test.ts",
      "tests/app/fence-workers-remote-units.test.ts",
      "tests/app/fence-workers-claimed-units.test.ts",
      "tests/app/fence-child-workers-units.test.ts",
      "tests/app/{reclaim-pacing,waiting-parent}-units.test.ts",
      "tests/app/waiting-slots.test.ts",
      "tests/app/isolated-hung-process.test.ts",
      "tests/app/isolated-supervisor.test.ts",
      "tests/app/fence-workers-step-frame.test.ts",
      "tests/app/{child-claim-room,child-end-once,child-failure-once,child-lease-refused,child-queue-wake,finished-child-claim,lost-claim-reclaim,remote-child-wake,remote-child-yield}.test.ts",
    ],
  },
});
