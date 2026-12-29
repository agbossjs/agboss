import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the spend of a thread's memory (#1366, shard `ledger-memory` of `stryker.config.mjs`): the compactions before an execution. One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/memory/compaction.test.ts",
      "tests/memory/custom-compaction.test.ts",
      "tests/memory/memory.test.ts",
      "tests/run/ledger-memory-units.test.ts",
      "tests/run/ledger-compaction.test.ts",
      "tests/run/ledger-compaction-parts.test.ts",
      // #1661: what is due beside a turn that has not ended and a thread's limits
      "tests/run/compaction-due.test.ts",
      "tests/memory/kept-history.test.ts",
      "tests/memory/kept-history-rules.test.ts",
    ],
  },
});
