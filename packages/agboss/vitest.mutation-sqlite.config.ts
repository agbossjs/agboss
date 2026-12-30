import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the SQLite fencing stores (#626, shard `sqlite-stores` of
 * `stryker.config.mjs`): the store conformance on two connections to one file — every contract
 * and the interleavings —, the stores' own edges, and the fence, the fenced effect and the outbound
 * call run on them. One process, no nested vitest and no pods.
 * Only the tests that kill the mutants of the four `sqlite-*` shards are listed: the first run, in one worker, stays far below
 * Stryker's 10 min (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{fenced-effect-sqlite,lease-skew-charge}.test.ts",
      "tests/infrastructure/{cluster-lease-erasure,cluster-lease,cluster-steer,ended-tree-contract}.test.ts",
      "tests/infrastructure/{ended-tree-gc,erased-marks-stores,erasure-late-writes}.test.ts",
      "tests/infrastructure/execution-lease-marks-bites.test.ts",
      "tests/infrastructure/{fence-fingerprint,pause-fence-units,store-conformance.sqlite}.test.ts",
      "tests/infrastructure/{tree-data-probe-contract,tree-fence-stores}.test.ts",
      "tests/infrastructure/sqlite/{mutation-1356-sqlite-attempt,mutation-1356-sqlite-calls-units}.test.ts",
      "tests/infrastructure/sqlite/{mutation-1356-sqlite-calls,mutation-1356-sqlite-cluster}.test.ts",
      "tests/infrastructure/sqlite/mutation-1356-sqlite-fenced-effect.test.ts",
      "tests/infrastructure/sqlite/mutation-1356-sqlite-gate-guard.test.ts",
      "tests/infrastructure/sqlite/mutation-1356-sqlite-lease-priority.test.ts",
      "tests/infrastructure/sqlite/mutation-1356-sqlite-lock-wait.test.ts",
      "tests/infrastructure/sqlite/{mutation-1356-sqlite-stores-undo-units,mutation-1356-sqlite-tx}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-child-queue-watch,sqlite-clean-retry}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-connection-units,sqlite-fenced-effect}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-fencing-edges,sqlite-instances,sqlite-lock-wait}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-remote-children,sqlite-run-once-hold}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-schema-migration,sqlite-schema-version}.test.ts",
      "tests/infrastructure/sqlite/{stored-not-json-sites,stored-wrong-json-sites}.test.ts",
    ],
  },
});
