import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the slots of a `@Schedule` (#1615, shard `schedules` of `stryker.config.mjs`): the cron
 * grammar, the slots around daylight-saving changes and the working-calendar filter. Pure functions of an instant:
 * one process, no clock, no store, no pods.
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
      "tests/config/schedule-shelf.test.ts",
      "tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts",
      "tests/infrastructure/sqlite/sqlite-schedule.test.ts",
    ],
  },
});
