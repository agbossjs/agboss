import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `once-child-settled` (split from `once-child`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/owed-effects.test.ts",
      "tests/app/queued-child-failed-vs-pause.test.ts",
      "tests/app/queued-child-forgotten.test.ts",
      "tests/app/queued-child-stream-config-units.test.ts",
      "tests/app/remote-effects{,-lost,-callers}.test.ts",
      "tests/app/{child-effects-kept,effects-under-way,owed-report}-units.test.ts",
      "tests/app/{child-end-once,child-failure-once,finished-child-claim,remote-child-wake,remote-child-yield,child-claim-room,child-lease-refused,child-queue-wake}.test.ts",
      "tests/app/{child-idle-units,child-returns-units,step-loss-units,fence-workers-claimed-units}.test.ts",
      "tests/app/{lost-child-api-parent,isolated-target-reclaim}.test.ts",
      "tests/app/{nested-pauses,nested-branches,reassigned-child-row,unmatched-answer}.test.ts",
      "tests/app/{queued-child-streamed,child-end-event.units}.test.ts",
      "tests/app/{settled-children,child-losses,kept-entries}-units.test.ts",
      "tests/application/{child-settling-units,instance-step-slots-units}.test.ts",
      "tests/budgets/remote-child-marks.test.ts",
      "tests/execution-stream/cross-instance-watch.test.ts",
      "tests/finops/handed-over-spend.test.ts",
      "tests/flow/runtime/child*.test.ts",
      "tests/flow/runtime/given-up-units.test.ts",
      "tests/flow/runtime/other-worker.test.ts",
      "tests/flow/runtime/recorded-end-units.test.ts",
      "tests/flow/runtime/remote-child-end.units.test.ts",
      "tests/flow/runtime/remote-children*.test.ts",
      "tests/infrastructure/execution-history-owed.test.ts",
      "tests/pii/chain-remote.test.ts",
      "tests/resume/{handed-down,queued-child}-answer-fit.test.ts",
    ],
  },
});
