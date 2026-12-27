import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the tenants' share of the durable queues (#1616, shard `queue-fairness` of `stryker.config.mjs`):
 * the options and their rule, the profiles' fields, the pure rules of the order and the cap, and the two queues' contracts on the
 * in-memory and the SQLite store. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/analyse/queue-fairness-rules.test.ts",
      "tests/infrastructure/tenant-fairness.test.ts",
      "tests/infrastructure/queue-fairness.contract.test.ts",
      "tests/infrastructure/tenant-queue-state-erasure.test.ts",
      "tests/app/queue-fairness-workers.test.ts",
      "tests/app/queue-fairness-places.test.ts",
      "tests/app/queue-fairness-isolated.test.ts",
      "tests/app/queue-fairness-trees.test.ts",
      "tests/app/waiting-mark.test.ts",
      "tests/app/waiting-mark-healing.test.ts",
      "tests/app/queue-fairness-look-again.test.ts",
      "tests/metrics/queue-fairness-metrics.test.ts",
      "tests/infrastructure/wrong-queues.test.ts",
      "tests/infrastructure/wrong-pairs.test.ts",
      "tests/infrastructure/waiting-mark-after-sweep.test.ts",
      "tests/infrastructure/queue-fairness-regressions.test.ts",
      "tests/infrastructure/queue-fairness-parity.test.ts",
      "tests/infrastructure/sqlite-fair-claim-plan.test.ts",
      "tests/infrastructure/sqlite-fair-front.test.ts",
      "tests/infrastructure/queue-fairness-bound.test.ts",
      "tests/infrastructure/lease-place.test.ts",
      // #1897: a child's withdrawal under its parent's lease
      "tests/infrastructure/child-withdrawal.contract.test.ts",
      // split-backend fairness contracts (cross-backend activeCountsByTenant)
      "tests/infrastructure/split-queue-stores.test.ts",
      "tests/infrastructure/split-queue-further.test.ts",
      "tests/infrastructure/split-queue-regressions.test.ts",
      "tests/infrastructure/split-queue-single-backend.test.ts",
      "tests/infrastructure/split-money-corners.test.ts",
      "tests/app/cross-backend-fairness.test.ts",
      "tests/infrastructure/queue-fairness-edge-cases.test.ts",
      "tests/app/fence-checkpoint-lease-units.test.ts",
      "tests/app/fence-workers-remote-units.test.ts",
      "tests/infrastructure/sqlite/mutation-1356-sqlite-calls-units.test.ts",
      "tests/infrastructure/wrong-parks.test.ts",
    ],
  },
});
