import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `undone-effects-verdict` (split from `undone-effects`). One process, no sockets.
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
      "tests/app/{fenced-effect-observed,business-key,undo-business-key}.test.ts",
      "tests/app/{undone-effects,undone-effects-race,undone-effects-takeover,undo-older-row}.test.ts",
      "tests/flow/runtime/{output-needed,held-undo-units,undo-owner-units,undo-target-units,undo-units}.test.ts",
      "tests/infrastructure/{attempt-owner,effect-undo-units,store-conformance.in-memory}.test.ts",
    ],
  },
});
