import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `once-child-remote` (split from `once-child`). One process, no pods.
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
      "tests/app/child-losses-units.test.ts",
      "tests/app/child-queue-wake.test.ts",
      "tests/app/finished-child-claim.test.ts",
      "tests/app/isolated-target-reclaim.test.ts",
      "tests/app/kept-entries-units.test.ts",
      "tests/app/lost-child-api-parent.test.ts",
      "tests/app/nested-pauses.test.ts",
      "tests/app/queued-child-forgotten.test.ts",
      "tests/app/queued-child-streamed.test.ts",
      "tests/app/reassigned-child-row.test.ts",
      "tests/app/remote-child-wake.test.ts",
      "tests/app/remote-child-yield.test.ts",
      "tests/app/settled-children-units.test.ts",
      "tests/budgets/remote-child-marks.test.ts",
      "tests/flow/runtime/child-answered-interrupts.units.test.ts",
      "tests/flow/runtime/child-failure.test.ts",
      "tests/flow/runtime/child-parked-units.test.ts",
      "tests/flow/runtime/child-remote-claim-units.test.ts",
      "tests/flow/runtime/child-remote-ended-units.test.ts",
      "tests/flow/runtime/child-runner.units.test.ts",
      "tests/flow/runtime/child-stopped-units.test.ts",
      "tests/flow/runtime/child-studio.test.ts",
      "tests/flow/runtime/child-tree-units.test.ts",
      "tests/flow/runtime/child-unwind-units.test.ts",
      "tests/flow/runtime/other-worker.test.ts",
      "tests/flow/runtime/remote-child-end.units.test.ts",
      "tests/flow/runtime/remote-children-rules.test.ts",
      "tests/flow/runtime/remote-children.test.ts",
    ],
  },
});
