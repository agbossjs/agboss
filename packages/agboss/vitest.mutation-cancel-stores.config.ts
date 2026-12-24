import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the cancel fence of the in-memory and SQLite stores (#1356, shard `cancel-stores`
 * of `stryker.config.mjs`): the check, the mark on the tree's fence row (#1336), the erasure check, the lease and tree-fence schema, the fenced
 * effects' retention. One process, no nested vitest and no pods.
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
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/cancel-stores-units.test.ts",
      "tests/infrastructure/in-memory-database-units.test.ts",
      "tests/infrastructure/sqlite/sqlite-connection-units.test.ts",
      // the SQLite connection (sqlite-connection.ts is mutated whole): its busy retry, its options, its schema helpers
      "tests/infrastructure/sqlite/{sqlite-connection,sqlite-path,sqlite-instances,sqlite-schema-version}.test.ts",
      "tests/infrastructure/sqlite/sqlite-cancel-child.test.ts",
      "tests/infrastructure/tree-fence-stores.test.ts",
    ],
  },
});
