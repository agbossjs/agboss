import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the files for models and the PII key hierarchy (#1269, shard `files-pii` of
 * `stryker.config.mjs`): the views, the redacted copy and its cache, the transcription cache, the redactor's
 * values and regions, the answer and tool files, the start rules, and every digest of the PII key — tokens,
 * the policy set's hash, the redaction and mask cache keys. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/files/*.test.ts",
      // #899: the messages of a tool's files: counts, sizes, masking, spend
      "tests/sweep-1366h/graph/collect-node-1366h.test.ts",
      "tests/sweep-1366h/graph/collect-node-file-limits.test.ts",
      // #1689: a heavy field is a summary in what an observer keeps, whole in the run
      "tests/dto/observability-summary.test.ts",
      "tests/dto/observability-summary-corners.test.ts",
      "tests/pii/*.test.ts",
      // #1703: the media builders and what goes on the wire
      "tests/llm/decision-media.test.ts",
      "tests/llm/decision-no-limits.test.ts",
      "tests/llm/media-audit.test.ts",
      // #1401: the sealed checkpoint and the piiSecret rule
      "tests/app/sealed-checkpointer.test.ts",
      "tests/app/sealed-checkpointer-units.test.ts",
      "tests/application/pii-secret-durable.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      "tests/run/file-processors-hash.test.ts",
      // #1356: the inline offload
      "tests/config/file-policies-shelf.test.ts",
      "tests/app/inline-cap-answer-1316c.test.ts",
      // #1356: the file policy's problems, expiry and errors are pinned beside the A2A file options
      "tests/a2a/files/mutation/a2a-file-options-pins.test.ts",
      "tests/a2a/files/mutation/a2a-file-errors-pins.test.ts",
      "tests/a2a/files/file-ttl-1316b.test.ts",
      "tests/a2a/files/a2a-file-store-rules.test.ts",
      "tests/a2a/files/a2a-file-units.test.ts",
    ],
  },
});
