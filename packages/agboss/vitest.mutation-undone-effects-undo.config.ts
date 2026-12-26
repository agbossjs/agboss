import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `undone-effects-undo` (split from `undone-effects`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/business-key.test.ts",
      "tests/app/effect-makers.test.ts",
      "tests/app/fenced-effect-observed.test.ts",
      "tests/app/foreign-undo-mixed.test.ts",
      "tests/app/foreign-undo-side-path.test.ts",
      "tests/app/foreign-undo.test.ts",
      "tests/app/undo-business-key.test.ts",
      "tests/app/undo-older-row.test.ts",
      "tests/app/undo-owner.test.ts",
      "tests/app/undone-effects-race.test.ts",
      "tests/app/undone-effects-takeover.test.ts",
      "tests/app/undone-effects.test.ts",
      "tests/flow/runtime/held-undo-units.test.ts",
      "tests/flow/runtime/output-needed.test.ts",
      "tests/flow/runtime/undo-owner-units.test.ts",
      "tests/flow/runtime/undo-target-units.test.ts",
      "tests/flow/runtime/undo-units.test.ts",
      "tests/infrastructure/attempt-owner.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
    ],
  },
});
