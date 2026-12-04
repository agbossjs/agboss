import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the erasure files (#1471, shard `erasure` of `stryker.config.mjs`): the lease store's job
 * and block state, the tombstones of the fenced effects and the outbound calls, and `app.eraseData` end to end on the
 * in-memory stores. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts"],
    include: [
      "tests/app/erase-data*.test.ts",
      "tests/app/erase-actor*.test.ts",
      "tests/app/erase-scope*.test.ts",
      "tests/infrastructure/actor-*.test.ts",
      "tests/infrastructure/erase*.test.ts",
      "tests/infrastructure/erasure-*.test.ts",
      // a store's erasure waits for another process's lock, then runs once (served, never `database is locked`)
      "tests/infrastructure/sqlite/sqlite-write-lock-wait.test.ts",
      "tests/run/new-run-id.test.ts",
    ],
  },
});
