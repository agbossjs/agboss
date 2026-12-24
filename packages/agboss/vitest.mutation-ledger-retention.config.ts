import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on what the retention sweep removes and a knowledge base's scope and spend (#1366, shard `ledger-retention` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1620: a dry run writes no knowledge base
      "tests/app/dry-run-seams.test.ts",
      "tests/budgets/ledger-entry-retention.test.ts",
      "tests/infrastructure/recovery-log-repair.test.ts",
      // #1661: the ended trees' metadata and the adaptive look of the sweep
      "tests/infrastructure/ended-tree-gc.test.ts",
      "tests/turns/prune-turns.test.ts",
      // review 0.1.4 C1, C3: the window counts the Turns memory reads; a look never loses a run starting on its thread
      "tests/turns/prune-turns-readable.test.ts",
      "tests/memory/ttl-sweep.test.ts",
      "tests/run/run-thread-gap.test.ts",
      "tests/infrastructure/a2a-task-pin.test.ts",
      "tests/rag/context.test.ts",
      "tests/rag/scope.test.ts",
      "tests/rag/rerank-pii.test.ts",
      "tests/rag/tenant-isolation.test.ts",
      "tests/infrastructure/ledger-retention-units.test.ts",
      "tests/app/audit-sweep-takeover.test.ts",
      "tests/rag/ledger-rag-spend.test.ts",
      "tests/metrics/rag-and-channel-metrics.test.ts",
      "tests/rag/ledger-rag-meta.test.ts",
      // #1519: a @Rag's embedding settings and its embeddings spend joined once
      "tests/rag/ledger-rag-embeddings.test.ts",
      // #1551: the retrieval policy's wiring, the query embedded once, the arms of one scope fused
      "tests/rag/hybrid-policy.test.ts",
      "tests/rag/composite-hybrid.test.ts",
      "tests/rag/hybrid-wiring.test.ts",
    ],
  },
});
