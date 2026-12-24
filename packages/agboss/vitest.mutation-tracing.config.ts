import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the W3C trace context (#1611, shard `tracing` of `stryker.config.mjs`): the strict
 * `traceparent` / `tracestate` reader, where a pass's trace begins — a verified caller's, a queued child's, a
 * resume's, a takeover's — and the links it carries, and what the spans and the pause record keep of them. One
 * process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/tracing/w3c-trace-context.test.ts",
      "tests/tracing/distributed-propagation.test.ts",
      "tests/tracing/temporal-span-links.test.ts",
      "tests/tracing/trace-context-units.test.ts",
      "tests/tracing/peer-sensitive-spans.test.ts",
      "tests/tracing/child-error-spans.test.ts",
      "tests/pii/tree-rules.test.ts",
      "tests/app/sensitive-values-told.test.ts",
    ],
  },
});
