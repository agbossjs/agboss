import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on whose an effect is and on its undo (#1621, shard `undone-effects` of `stryker.config.mjs`): the units
 * of the undo's choice, owner and verdict, the store contracts in memory, and the flows on both stores. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{effect-makers,foreign-undo,foreign-undo-mixed,foreign-undo-side-path,undo-owner}.test.ts",
      "tests/app/{undone-effects,undone-effects-race,undone-effects-takeover,undo-older-row}.test.ts",
      "tests/app/{fenced-effect-observed,business-key,undo-business-key}.test.ts",
      "tests/flow/runtime/{output-needed,held-undo-units,undo-owner-units,undo-target-units,undo-units}.test.ts",
      "tests/infrastructure/{attempt-owner,store-conformance.in-memory}.test.ts",
    ],
  },
});
