import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the PII key hierarchy and what it masks (#1269, shard `pii` of `stryker.config.mjs`; split
 * from the shard `files-pii` in #1696): every digest of the PII key — tokens, the policy set's hash, the redaction and
 * mask cache keys — the media of a decision, the observer's view of a value, the sealed checkpoint. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // the start rules a sensitive field of a file is read under
      "tests/files/pii-start-rules.test.ts",
      // #1689: a heavy field is a summary in what an observer keeps, whole in the run
      "tests/dto/observability-summary.test.ts",
      "tests/dto/observability-summary-corners.test.ts",
      "tests/pii/*.test.ts",
      // #1774: the framework's own lines through the log's queue
      "tests/logging/framework-lines.test.ts",
      "tests/finops/paid-then-failed.test.ts",
      // #1703: the media builders and what goes on the wire
      "tests/llm/decision-media.test.ts",
      "tests/llm/decision-no-limits.test.ts",
      "tests/llm/media-audit.test.ts",
      // #1401: the sealed checkpoint and the piiSecret rule
      "tests/app/sealed-checkpointer.test.ts",
      "tests/app/sealed-checkpointer-units.test.ts",
      "tests/app/{sealed-outbound-calls,outbound-call-masks}.test.ts",
      // #1763: a value the run holds, hidden in the texts of its record that do not name it
      "tests/app/history-known-values.test.ts",
      "tests/application/pii-secret-durable.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      "tests/run/file-processors-hash.test.ts",
    ],
  },
});
