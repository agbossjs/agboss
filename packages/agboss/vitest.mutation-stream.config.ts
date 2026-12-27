import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the streaming modules (#1048, shard `stream` of `stryker.config.mjs`):
 * what the run's stream tells and retracts, the PII reveal and the hold-back, the fallback's
 * streamed answer, the A2A artifact, the SSE writer and the subscribers' queue. One process, no
 * nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/stream/**/*.test.ts",
      // #1613: the text of a run recorded in its tree's stream: masked as it is said, held, retracted, its tool calls
      "tests/execution-stream/{stream-observability-masker,stream-masker-edges,stream-masker-bounds,stream-masker-proof,stream-masker-unbounded,stream-segment-cut,stream-recording-tap,recorded-run}.test.ts",
      "tests/models/streaming/*.test.ts",
      "tests/models/openrouter-routing.test.ts",
      // #1517: what an Anthropic stream that failed mid-way had spent
      "tests/models/anthropic/anthropic-stream.test.ts",
      // #1462: the whole stream's ceiling of a transport's call
      "tests/models/transport/transport-stream-*.test.ts",
      "tests/models/transport/transport-usage-shape-*.test.ts",
      // the decision priced by its provider's table (src/finops/decision-price.ts)
      "tests/models/component-prices-kinds.test.ts",
      "tests/a2a/server/{a2a-sse-*,a2a-subscriber-queue*,a2a-artifact-view*,a2a-local-runs*,a2a-stream*}.test.ts",
      // #1356: the charge of a call
      "tests/finops/charged-call.test.ts",
      "tests/finops/charged-call-shared-abort.test.ts",
      "tests/models/transport/failed-call.test.ts",
      "tests/models/transport/unusable-chat-answers.test.ts",
      "tests/models/fallback-chain-spend.test.ts",
      "tests/metrics/decision-broken-answers.test.ts",
      "tests/finops/paid-then-failed.test.ts",
      "tests/finops/open-calls.test.ts",
      "tests/finops/timeout-spend.test.ts",
    ],
  },
});
