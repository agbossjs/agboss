import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `fork-source` (split from `fork`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fork/fork-app.test.ts",
      "tests/app/fork/fork-audit.test.ts",
      "tests/app/fork/fork-boundary-mode.test.ts",
      "tests/app/fork/fork-cap.test.ts",
      "tests/app/fork/fork-checkpoint.test.ts",
      "tests/app/fork/fork-checkpoints.test.ts",
      "tests/app/fork/fork-components.test.ts",
      "tests/app/fork/fork-effects.test.ts",
      "tests/app/fork/fork-erased.test.ts",
      "tests/app/fork/fork-erasure.test.ts",
      "tests/app/fork/fork-keys.test.ts",
      "tests/app/fork/fork-live-graph.test.ts",
      "tests/app/fork/fork-live.test.ts",
      "tests/app/fork/fork-overrides.test.ts",
      "tests/app/fork/fork-owner.test.ts",
      "tests/app/fork/fork-places.test.ts",
      "tests/app/fork/fork-rehydrate.test.ts",
      "tests/app/fork/fork-safety.test.ts",
      "tests/app/fork/fork-search.test.ts",
      "tests/app/fork/fork-settled.test.ts",
      "tests/app/fork/fork-surrogates.test.ts",
      "tests/app/fork/fork-tenant.test.ts",
      "tests/app/fork/fork-tool-approval.test.ts",
      "tests/app/fork/fork-trust-units.test.ts",
      "tests/app/fork/fork-trust.test.ts",
      "tests/app/fork/fork-undo.test.ts",
      "tests/app/fork/live-fork-corners.test.ts",
    ],
  },
});
