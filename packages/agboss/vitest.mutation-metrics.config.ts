import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the provider, RAG and channel metrics (#1612, shard `metrics` of `stryker.config.mjs`): the
 * meters of a call, a retrieval, a rerank and a delivery, the breaker's state set, the outcome of a failed call and the
 * wiring of a streamed call, a fallback and a reranker into them. One process.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/metrics/model-provider-metrics.test.ts",
      "tests/metrics/model-call-wiring.test.ts",
      "tests/metrics/rag-channel-wiring.test.ts",
      "tests/metrics/rag-and-channel-metrics.test.ts",
      "tests/metrics/metric-catalog.test.ts",
      "tests/metrics/bound-model-metering.test.ts",
      "tests/metrics/operation-emission.test.ts",
    ],
  },
});
