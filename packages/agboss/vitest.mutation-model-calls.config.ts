import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a model call's attempts over HTTP (#1745, shard `model-calls` of `stryker.config.mjs`): the
 * attempt runner, the circuit breaker, the provider's fetch and the per-attempt headers. One process, no nested vitest
 * and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/models/per-attempt.test.ts",
      "tests/models/model-calls-*.test.ts",
      "tests/models/circuit-breaker*.test.ts",
      "tests/models/circuit-state-change.test.ts",
      "tests/models/gate-pass-release.test.ts",
      "tests/models/rate-limit*.test.ts",
      "tests/models/retry*.test.ts",
      "tests/models/slow-provider.test.ts",
      "tests/models/unsupported-input.test.ts",
      "tests/models/provider-without-breaker.test.ts",
      "tests/models/streaming/stall-timeout.test.ts",
      "tests/models/streaming/stream-duration.test.ts",
      "tests/models/streaming/json-as-stream.test.ts",
      "tests/models/streaming/http-streaming*.test.ts",
      "tests/models/bedrock/bedrock-review-*.test.ts",
      "tests/models/bedrock/bedrock-stream-resilience.test.ts",
      "tests/sweep-1366h/models/*.test.ts",
      "tests/models/tenant-weight.test.ts",
      "tests/models/tenant-fair-queue.test.ts",
      "tests/models/gate-waiter.test.ts",
      "tests/models/provider-gate-*.test.ts",
      "tests/models/shadow-shedding.test.ts",
      "tests/models/fallback-chain.test.ts",
      "tests/models/streaming/*.test.ts",
      "tests/models/transport/transport-resilience.test.ts",
      "tests/core/observers/circuit-state-hook.test.ts",
      "tests/eval/shadow/shadow-world.test.ts",
      "tests/llm/timeouts.test.ts",
      // #1317: inside a runOnce the call is refused before anything is sent
      "tests/app/run-once-external-calls.test.ts",
    ],
    // a live provider's stream is no unit test
    exclude: ["tests/models/streaming/live-*.test.ts"],
  },
});
