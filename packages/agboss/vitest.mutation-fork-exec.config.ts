import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `fork-exec` (split from `fork`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fork/fork-audit.test.ts",
      "tests/app/fork/fork-live-graph.test.ts",
      "tests/app/fork/fork-live-units.test.ts",
      "tests/app/fork/fork-surrogates.test.ts",
      "tests/app/fork/fork-tenant.test.ts",
      "tests/app/fork/fork-trust-units.test.ts",
      "tests/app/fork/live-fork-corners.test.ts",
    ],
  },
});
