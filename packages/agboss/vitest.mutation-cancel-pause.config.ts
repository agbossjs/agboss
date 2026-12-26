import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `cancel-pause` (split from `cancel`). One process, no sockets.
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
      "tests/app/cancel-parked-sweep.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/cancel-requests-units.test.ts",
      "tests/app/cancel-tree-units.test.ts",
      "tests/app/cancel-watch-units.test.ts",
      "tests/app/ended-tree-units.test.ts",
      "tests/app/external-pause-units.test.ts",
      "tests/app/interrupt-controls-units.test.ts",
      "tests/app/interrupt-thread-units.test.ts",
      "tests/app/operator-caller-units.test.ts",
      "tests/app/parked-units.test.ts",
      "tests/app/parked-wake-units.test.ts",
      "tests/app/pause-parked-orphan.test.ts",
      "tests/app/recover-root-units.test.ts",
      "tests/app/stalled-pass-units.test.ts",
      "tests/app/stop-between-passes-recovery.test.ts",
      "tests/app/stop-between-passes.test.ts",
      "tests/app/stop-damaged-checkpoint.test.ts",
      "tests/app/tree-drain-units.test.ts",
      "tests/app/tree-ends-units.test.ts",
      "tests/app/tree-moves-units.test.ts",
      "tests/app/unpause-move-units.test.ts",
      "tests/infrastructure/orphan-pauses.test.ts",
      "tests/infrastructure/orphan-wakes.test.ts",
      "tests/infrastructure/recovery-erasures.test.ts",
      "tests/infrastructure/recovery-retention.test.ts",
      "tests/infrastructure/recovery-wake-burst.test.ts",
      "tests/infrastructure/recovery-wake-order.test.ts",
    ],
  },
});
