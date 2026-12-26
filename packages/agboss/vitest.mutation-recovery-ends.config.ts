import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `recovery-ends` (split from `recovery`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/answered-wake-units.test.ts",
      "tests/app/cancel-before-record.test.ts",
      "tests/app/cancel-bound-units.test.ts",
      "tests/app/cancel-fence.test.ts",
      "tests/app/cancel-parked-sweep.test.ts",
      "tests/app/cancel-queued-codec.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/cancel-remote-units.test.ts",
      "tests/app/cancel-requests-units.test.ts",
      "tests/app/cancel-tree-units.test.ts",
      "tests/app/cancel-watch-units.test.ts",
      "tests/app/cancel-x-pause-expiry-units.test.ts",
      "tests/app/cancel-x-runs-units.test.ts",
      "tests/app/cancelled-output.test.ts",
      "tests/app/ended-tree-units.test.ts",
      "tests/app/left-answers.test.ts",
      "tests/app/lost-attempt.test.ts",
      "tests/app/parked-wake-units.test.ts",
      "tests/app/recover-root-units.test.ts",
      "tests/app/recovery-pass-trace-units.test.ts",
      "tests/app/recovery-take-units.test.ts",
      "tests/app/stalled-pass-units.test.ts",
      "tests/app/store-outages.test.ts",
      "tests/app/takeover-streak.test.ts",
      "tests/app/tree-drain-units.test.ts",
      "tests/app/tree-ends-units.test.ts",
      "tests/app/tree-moves-units.test.ts",
      "tests/app/without-recovery.test.ts",
      "tests/application/answered-watch-units.test.ts",
      "tests/infrastructure/answered-watch-sweep.test.ts",
      "tests/infrastructure/finish-over-mark.test.ts",
      "tests/infrastructure/orphan-pauses.test.ts",
      "tests/infrastructure/orphan-wakes.test.ts",
      "tests/infrastructure/recovery-erasures.test.ts",
      "tests/infrastructure/recovery-retention.test.ts",
      "tests/infrastructure/recovery-wake-burst.test.ts",
      "tests/infrastructure/recovery-wake-order.test.ts",
      "tests/infrastructure/root-wakes-units.test.ts",
    ],
  },
});
