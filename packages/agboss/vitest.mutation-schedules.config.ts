import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the slots of a `@Schedule` (#1615, shard `schedules` of `stryker.config.mjs`): the cron
 * grammar, the slots around daylight-saving changes, the working-calendar filter, what a look decides, and the firing itself
 * on the stores in memory and on SQLite, under a virtual clock. The random search and the killed processes are left out.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/schedules/cron-parser.test.ts",
      "tests/schedules/cron-dst.test.ts",
      "tests/schedules/schedule-calendar.test.ts",
      "tests/schedules/calendar-search.test.ts",
      "tests/schedules/misfire-and-interval.test.ts",
      "tests/schedules/raw-slots.test.ts",
      "tests/schedules/schedule-rules.test.ts",
      "tests/schedules/schedule-describe.test.ts",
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
      "tests/metrics/schedule-metrics.test.ts",
      "tests/http/control-plane/routes-schedules.test.ts",
      "tests/config/schedule-shelf.test.ts",
      "tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts",
      "tests/infrastructure/sqlite/sqlite-schedule.test.ts",
    ],
  },
});
