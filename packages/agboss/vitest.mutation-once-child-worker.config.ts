import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `once-child-worker` (split from `once-child`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/child-claim-room.test.ts",
      "tests/app/child-end-event.units.test.ts",
      "tests/app/child-end-once.test.ts",
      "tests/app/child-failure-once.test.ts",
      "tests/app/child-lease-refused.test.ts",
      "tests/app/child-queue-wake.test.ts",
      "tests/app/finished-child-claim.test.ts",
      "tests/app/isolated-target-reclaim.test.ts",
      "tests/app/kept-entries-units.test.ts",
      "tests/app/lost-child-api-parent.test.ts",
      "tests/app/queued-child-failed-vs-pause.test.ts",
      "tests/app/queued-child-forgotten.test.ts",
      "tests/app/queued-child-streamed.test.ts",
      "tests/execution-stream/cross-instance-watch.test.ts",
      "tests/finops/handed-over-spend.test.ts",
      "tests/flow/runtime/child-failure.test.ts",
      "tests/flow/runtime/remote-child-end.units.test.ts",
      "tests/resume/handed-down-answer-fit.test.ts",
      "tests/resume/queued-child-answer-fit.test.ts",
    ],
  },
});
