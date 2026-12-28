import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `schedules-stores` (split from `schedules`, #1609): the in-memory and SQLite
 * schedule repositories, rows, steps, sync, and report. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/schedules/schedule-sync.test.ts",
      "tests/schedules/schedule-plan.test.ts",
      "tests/schedules/schedule-plan-search.test.ts",
      "tests/schedules/schedule-plan-identity.test.ts",
      "tests/schedules/schedule-crash-{fire,deploy,operator,erasure}.test.ts",
      "tests/schedules/schedule-start.test.ts",
      "tests/schedules/schedule-firing.test.ts",
      "tests/schedules/schedule-reservation.test.ts",
      "tests/schedules/scheduled-root.test.ts",
      "tests/schedules/scheduler.test.ts",
      "tests/schedules/schedule-{controls,trigger,erasure}.test.ts",
      "tests/schedules/schedule-{snapshot,trigger-builds,reserved-erasure,reserved-overlap}.test.ts",
      "tests/schedules/waiting-run.test.ts",
      "tests/schedules/schedule-stores-survivors.test.ts",
      "tests/metrics/schedule-metrics.test.ts",
      "tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts",
      "tests/infrastructure/schedule-broken-stores.test.ts",
      "tests/infrastructure/schedule-fire-erasure.test.ts",
      "tests/infrastructure/sqlite/sqlite-schedule.test.ts",
    ],
  },
});
