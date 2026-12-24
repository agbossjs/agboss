import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the execution stream (#1613, shard `execution-stream` of `stryker.config.mjs`): its store
 * contract on the in-memory and the SQLite stores (only that contract: `MUTATION_SHARD` leaves the others out), the
 * reader that follows a tree from a cursor and its views, the masker and the recorder that write it, and the
 * server-sent events that carry it. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts",
      "tests/execution-stream/*.test.ts",
      // #1614: the sweep erases what an erasure had left
      "tests/infrastructure/erased-trees-finished.test.ts",
      "tests/application/retention-units.test.ts",
    ],
  },
});
