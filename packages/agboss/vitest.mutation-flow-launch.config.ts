import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the flow's launches, quorums, children and recursion (#1457, shard `flow-launch` of `stryker.config.mjs`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/analyse/*.test.ts",
      "tests/sweep-1366h/flow/analyse/*.test.ts",
      "tests/application/isolated-worker-rules.test.ts",
      "tests/flow/runtime/remote-children-rules.test.ts",
      "tests/config/placement-shelf.test.ts",
      "tests/flow/builder-*.test.ts",
      "tests/flow/quorum-step-limits.test.ts",
    ],
  },
});
