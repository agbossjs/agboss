import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `schedules-stores` (split from `schedules`, #1609): the in-memory and SQLite
 * schedule repositories, rows, steps, sync, and report. One process, no sockets.
 * Only the tests that kill this shard's mutants are listed: its first run, in one worker, stays far below Stryker's 10 min (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/{schedule-broken-stores,schedule-fire-erasure}.test.ts",
      "tests/infrastructure/{store-conformance.in-memory,store-conformance.sqlite}.test.ts",
      "tests/infrastructure/sqlite/sqlite-schedule.test.ts",
      "tests/metrics/schedule-metrics.test.ts",
      "tests/schedules/{schedule-controls,schedule-crash-deploy,schedule-erasure,schedule-firing}.test.ts",
      "tests/schedules/{schedule-reservation,schedule-reserved-erasure,schedule-reserved-overlap}.test.ts",
      "tests/schedules/{schedule-stores-survivors,schedule-sync}.test.ts",
    ],
  },
});
