import { configDefaults, defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the online experiments (#1665, shard `experiments` of `stryker.config.mjs`): the experiment store
 * contract on the in-memory and the SQLite stores (only that contract: `MUTATION_SHARD` leaves the others out) and the units of
 * the experiment modules. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/store-conformance.{in-memory,sqlite}.test.ts",
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/experiments/*.test.ts",
      "tests/app/{tree-assignment,root-pins}.test.ts",
      "tests/application/{canary-instance,experiment-watch,left-trees}.test.ts",
      "tests/resume/pinned-tree-builds.test.ts",
      "tests/models/shadow-shedding.test.ts",
    ],
    // statistical simulations of thousands of looks: under instrumentation one outlasts testTimeout; unit CI runs them
    exclude: [
      ...configDefaults.exclude,
      "tests/experiments/repeated-looks.test.ts",
      "tests/experiments/evidence-exhaustive.test.ts",
    ],
  },
});
