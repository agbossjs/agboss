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
      "tests/infrastructure/sqlite/sqlite-tree-probe.test.ts",
      // #1620: a dry run writes no knowledge base
      "tests/app/dry-run-seams.test.ts",
      "tests/budgets/ledger-entry-retention.test.ts",
      "tests/infrastructure/recovery-log-repair.test.ts",
      // #1661: the ended trees' metadata and the adaptive look of the sweep
      "tests/infrastructure/ended-tree-gc.test.ts",
      "tests/application/ended-trees-own.test.ts",
      "tests/application/accepted-root-is-live.test.ts",
      "tests/schedules/schedule-retention-floor.test.ts",
      "tests/infrastructure/recovery-retention.test.ts",
      "tests/infrastructure/retention-beside-reads.test.ts",
      "tests/turns/idle-threads.test.ts",
      // #1689: the GC of fence rows — the lease store's cases, the stores' probes, the thread locator and the sabotages
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/fence-gc-units.test.ts",
      "tests/testing/contracts/fence-gc-sabotage.test.ts",
      "tests/infrastructure/sqlite/sqlite-fence-gc-question.test.ts",
      "tests/infrastructure/fence-gc-costs.test.ts",
      "tests/infrastructure/ended-trees-search.test.ts",
      "tests/infrastructure/late-file-after-gc.test.ts",
      "tests/infrastructure/pause-answer-move.test.ts",
      "tests/infrastructure/sqlite/sqlite-013-paused-child.test.ts",
      "tests/infrastructure/erase-files.test.ts",
      "tests/infrastructure/local-disk-cut-writes.test.ts",
      "tests/infrastructure/late-completion.test.ts",
      "tests/turns/prune-turns.test.ts",
      "tests/turns/kept-history.test.ts",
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
      "tests/infrastructure/ledger-retention-gap-kills.test.ts",
      "tests/infrastructure/ledger-retention-gap-kills-2.test.ts",
      "tests/run/append-on-thread-units.test.ts",
      "tests/app/audit-sweep-takeover.test.ts",
      "tests/rag/ledger-rag-spend.test.ts",
      "tests/metrics/rag-and-channel-metrics.test.ts",
      "tests/rag/ledger-rag-meta.test.ts",
      // #2015: whether a source keeps an index and can say it is empty (rag-source.ts), the setting shown (rag.ts)
      "tests/rag/empty-index*.test.ts",
      // #1519: a @Rag's embedding settings and its embeddings spend joined once
      "tests/rag/ledger-rag-embeddings.test.ts",
      // #1551: the retrieval policy's wiring, the query embedded once, the arms of one scope fused
      "tests/rag/hybrid-policy.test.ts",
      "tests/rag/composite-hybrid.test.ts",
      "tests/rag/hybrid-wiring.test.ts",
      // #1317: inside a runOnce the call is refused before anything is sent
      "tests/app/run-once-external-calls.test.ts",
      // #1621: a fork's dry run replays a kept RAG search under its scope and tenant
      "tests/app/fork/fork-search.test.ts",
      // #1890: parking an unstarted queued root (`parkInitialRun` in append-on-thread.ts)
      "tests/app/paused-queued-root.test.ts",
    ],
  },
});
