import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `once-child-owed` (split from `once-child`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/child-end-once.test.ts",
      "tests/app/child-lease-refused.test.ts",
      "tests/app/child-losses-units.test.ts",
      "tests/app/finished-child-claim.test.ts",
      "tests/app/isolated-target-reclaim.test.ts",
      "tests/app/kept-entries-units.test.ts",
      "tests/app/nested-pauses.test.ts",
      "tests/app/owed-effects.test.ts",
      "tests/app/queued-child-streamed.test.ts",
      "tests/app/remote-effects-callers.test.ts",
      "tests/app/remote-effects-lost.test.ts",
      "tests/app/remote-effects.test.ts",
      "tests/app/settled-children-units.test.ts",
      "tests/finops/handed-over-spend.test.ts",
      "tests/flow/runtime/child-failure.test.ts",
      "tests/flow/runtime/child-parked-units.test.ts",
      "tests/flow/runtime/child-pause.test.ts",
      "tests/flow/runtime/child-resume.test.ts",
      "tests/flow/runtime/child-studio.test.ts",
      "tests/flow/runtime/child-thread.test.ts",
      "tests/flow/runtime/child-unwind-units.test.ts",
      "tests/flow/runtime/remote-child-end.units.test.ts",
      "tests/flow/runtime/remote-children-rules.test.ts",
      "tests/infrastructure/execution-history-owed.test.ts",
    ],
  },
});
