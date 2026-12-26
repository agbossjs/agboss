import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `erasure-run` (split from `erasure`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/erase-actor-engine.test.ts",
      "tests/app/erase-actor-faults.test.ts",
      "tests/app/erase-actor-privacy.test.ts",
      "tests/app/erase-actor.test.ts",
      "tests/app/erase-added-abandon.test.ts",
      "tests/app/erase-child-elsewhere.test.ts",
      "tests/app/erase-claimed-only.test.ts",
      "tests/app/erase-data-collection-mark.test.ts",
      "tests/app/erase-data-reach.test.ts",
      "tests/app/erase-data.test.ts",
      "tests/app/erase-drain-time.test.ts",
      "tests/app/erase-engine.test.ts",
      "tests/app/erase-experiment-pins.test.ts",
      "tests/app/erase-forks.test.ts",
      "tests/app/erase-helpers.test.ts",
      "tests/app/erase-holders.test.ts",
      "tests/app/erase-late-start.test.ts",
      "tests/app/erase-retry.test.ts",
      "tests/app/erase-running-body.test.ts",
      "tests/app/erase-scope-faults.test.ts",
      "tests/app/erase-tree-failures.test.ts",
      "tests/infrastructure/actor-index.test.ts",
      "tests/infrastructure/erase-records.test.ts",
      "tests/infrastructure/erased-trees-finished.test.ts",
      "tests/infrastructure/erasure-late-files.test.ts",
      "tests/infrastructure/erasure-lease-rows.test.ts",
      "tests/infrastructure/erasure-ownerless.test.ts",
      "tests/infrastructure/erasure-references.in-memory.test.ts",
      "tests/rag/erase-rag-plan.test.ts",
      "tests/rag/erase-rag.test.ts",
    ],
  },
});
