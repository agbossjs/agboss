import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `schedules` (split in #1609): the cron grammar, DST-safe slots, calendar filter,
 * rules, decorator, and `describe`. One process, no sockets.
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
      "tests/schedules/slot-rest.test.ts",
      "tests/schedules/schedule-effect-guard.test.ts",
      "tests/schedules/former-slots.test.ts",
      "tests/schedules/schedule-due-units.test.ts",
      "tests/config/schedule-shelf.test.ts",
    ],
  },
});
