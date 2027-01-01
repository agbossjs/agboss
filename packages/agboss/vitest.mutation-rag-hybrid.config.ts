import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on hybrid retrieval (#1551, shard `rag-hybrid` of `stryker.config.mjs`): the policy, the capabilities and their checks, the fusion, the
 * pipeline's read and the composite, on the contract cases of the hybrid sources. One process, no nested vitest.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/rag/fusion.test.ts",
      "tests/rag/hybrid-*.test.ts",
      "tests/rag/composite-hybrid.test.ts",
      "tests/rag/search-identity.test.ts",
      "tests/rag/empty-index*.test.ts",
    ],
  },
});
