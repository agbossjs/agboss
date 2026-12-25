import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a child execution counted once (#1366, shard `once-child` of
 * `stryker.config.mjs`): a child's step in its parent, a child on any instance as its parent's step waits
 * for it, the queued child's pass on its worker and the end its worker announces. One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{queued-child-streamed,child-end-event.units}.test.ts",
      "tests/app/{child-end-once,child-failure-once,finished-child-claim,remote-child-wake,remote-child-yield,child-claim-room,child-lease-refused,child-queue-wake}.test.ts",
      "tests/flow/runtime/child*.test.ts",
      // a child that pauses twice: one pass an answer, matched by the pause it names
      "tests/app/{nested-pauses,nested-branches,reassigned-child-row,unmatched-answer}.test.ts",
      "tests/flow/runtime/remote-children*.test.ts",
      "tests/flow/runtime/remote-child-end.units.test.ts",
      "tests/flow/runtime/recorded-end-units.test.ts",
      "tests/budgets/remote-child-marks.test.ts",
      "tests/pii/chain-remote.test.ts",
      // #1614: an answer the worker of a child cannot use
      "tests/resume/{handed-down,queued-child}-answer-fit.test.ts",
      // #1613: a child on another instance records its text in its tree's stream, masked by its chain
      "tests/execution-stream/cross-instance-watch.test.ts",
      // #1356: the claim timeout of an OtherWorker child
      "tests/flow/runtime/other-worker.test.ts",
      // #1897: a lost child of a parent that runs no worker is put back in the queue
      "tests/app/{lost-child-api-parent,isolated-target-reclaim}.test.ts",
      // #1700: a queued child whose step failed before its tree's pause ends failed, never parked
      "tests/app/queued-child-failed-vs-pause.test.ts",
      // #1850: every effect of a child on another instance is undone once, or its tree is held
      "tests/app/remote-effects{,-lost,-callers}.test.ts",
      "tests/app/{settled-children,child-losses,kept-entries}-units.test.ts",
      "tests/app/owed-effects.test.ts",
      "tests/infrastructure/execution-history-owed.test.ts",
      "tests/app/queued-child-forgotten.test.ts",
      "tests/finops/handed-over-spend.test.ts",
    ],
  },
});
