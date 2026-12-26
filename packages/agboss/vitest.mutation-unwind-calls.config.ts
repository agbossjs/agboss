import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `unwind-calls` (split from `unwind`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/cancel-before-record.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/cancel-requests-units.test.ts",
      "tests/app/cancel-tree-units.test.ts",
      "tests/app/compensation/root-unwind-units.test.ts",
      "tests/app/kept-entries-units.test.ts",
      "tests/app/owed-undo-calls.test.ts",
      "tests/app/owed-undo-crash.sqlite.test.ts",
      "tests/app/owed-undo-crash.test.ts",
      "tests/app/remote-effects.test.ts",
      "tests/app/tree-unwind-units.test.ts",
      "tests/app/undo-once.matrix.test.ts",
      "tests/app/undo-pause-window.test.ts",
      "tests/app/unknown-call-cancel.test.ts",
      "tests/app/unknown-call-undo.test.ts",
      "tests/app/unwinding-takeover-units.test.ts",
    ],
  },
});
