import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the orphan look's end of a tree, the pause deadline's move and a child's announced failure (#1366, shard `fence-tree` of `stryker.config.mjs`).
 * One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fence-tree-units.test.ts",
      "tests/app/fence-tree-expiry-units.test.ts",
      "tests/app/tree-moves-units.test.ts",
      "tests/app/pause-expiry-units.test.ts",
      // #1065: the drain's passes and the expiry look
      "tests/app/drain-passes-units.test.ts",
      "tests/application/pause-expiry-look.test.ts",
      // #1341c: a child and a branch met by a pause
      "tests/flow/runtime/child-parked-units.test.ts",
      "tests/app/unpause-tree.test.ts",
    ],
  },
});
