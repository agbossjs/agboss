import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the wake demand (#786, shard `unleased-roots` of `stryker.config.mjs`): the published contract
 * with its seeded search on the in-memory, SQLite and hybrid stores, the application's read, the gauges, the KEDA query and
 * the simulation of a pool at zero. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/wake-demand.contract.test.ts",
      "tests/app/cluster-demand.test.ts",
      "tests/app/demand-refused.test.ts",
      "tests/application/child-demand-empty-pages.test.ts",
      "tests/application/hold-action-plan.test.ts",
      "tests/application/waiting-look.test.ts",
      "tests/application/wake-refuser.test.ts",
      "tests/app/unclaimable-roots.test.ts",
      "tests/app/cluster-demand-hybrid.test.ts",
      "tests/app/scale-to-zero.search.test.ts",
      "tests/app/root-worker*.test.ts",
      "tests/metrics/unleased-roots.test.ts",
      "tests/metrics/hand-over-window.test.ts",
      "tests/deploy/keda-queries.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      // #786: SQLite split-demand and lease-filter queries
      "tests/infrastructure/{split-queue-stores,split-queue-regressions,split-queue-further,split-queue-demand-parity,unleased-roots-edges}.test.ts",
    ],
  },
});
