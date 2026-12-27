import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `pii-withheld` (split from `pii`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/history-known-values.test.ts",
      "tests/app/sealed-checkpointer-units.test.ts",
      "tests/app/sealed-checkpointer.test.ts",
      "tests/app/{sealed-outbound-calls,outbound-call-masks}.test.ts",
      "tests/application/pii-secret-durable.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      "tests/dto/observability-summary-corners.test.ts",
      "tests/dto/observability-summary.test.ts",
      "tests/files/mutation-1356-small.test.ts",
      "tests/files/pii-start-rules.test.ts",
      "tests/finops/paid-then-failed.test.ts",
      "tests/infrastructure/sealed-outbound-calls.contract.test.ts",
      "tests/llm/decision-media.test.ts",
      "tests/llm/decision-no-limits.test.ts",
      "tests/llm/media-audit.test.ts",
      "tests/logging/framework-lines.test.ts",
      "tests/logging/log-mutants.test.ts",
      "tests/logging/log-pipeline.test.ts",
      "tests/logging/stuck-detector.test.ts",
      "tests/pii/*.test.ts",
      "tests/run/file-processors-hash.test.ts",
      "tests/sweep-1366h/graph/collect-node-1366h.test.ts",
      "tests/sweep-1366h/graph/collect-node-file-limits.test.ts",
    ],
  },
});
