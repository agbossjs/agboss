import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the bounds of time and tokens (#1462, shard `assembly-bounds` of `stryker.config.mjs`): the
 * timeouts of actions and of the code of read-only components, `maxTokens`, reasoning and `maxModelCalls`, what one
 * model call and one start can take at most. One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/models/{call-bound,token-bound-rules,reasoning,provider-rules-direct}.test.ts",
      "tests/components/{model-calls,code-timeout-rules}.test.ts",
      "tests/flow/analyse/{worst-bounds,worst-case-direct,steps-direct,bounded-steps,action-timeout}*.test.ts",
      "tests/describe/worst-bounds.test.ts",
      "tests/describe.test.ts",
      "tests/describe-application.test.ts",
      "tests/app/{code-timeout,action-timeout}.test.ts",
      "tests/channels/permitted-ask.test.ts",
      "tests/assembly-bounds/*.test.ts",
    ],
  },
});
