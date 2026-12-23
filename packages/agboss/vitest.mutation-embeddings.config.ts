import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on embeddings (#1519, shard `embeddings` of `stryker.config.mjs`): the drivers' wire, the
 * batched and budgeted run, the priced call, the assembly checks and the `$0` mocks; #1713: what an embedding reads
 * through (an agent's, an action's, the application's policies). One process, no nested vitest.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/models/embeddings/*.test.ts", "tests/pii/embeddings-*-1713.test.ts"],
  },
});
