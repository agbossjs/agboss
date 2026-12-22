import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the scope runtime: what a node reads and writes, the outdating cascade and the hydration of a read value (#1457, shard `scope-runtime` of `stryker.config.mjs`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/runtime/{outdating*,slices-*,required-input-hold,history*,thread-scope,metadata,child-outdating,scope-units-1457}.test.ts",
      "tests/flow/variadic-list-of-1288.test.ts",
      // #1571: a value a person supplied is made by HoldMissingInputTask at its visit
      "tests/flow/runtime/missing-input-pause.test.ts",
      "tests/flow/context/*.test.ts",
    ],
  },
});
