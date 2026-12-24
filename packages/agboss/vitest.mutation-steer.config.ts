import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the steer files (#1529, shard `steer` of `stryker.config.mjs`): the fence row's
 * directive on the in-memory and SQLite stores (the published contract's cases), the history's merge, the
 * delivery at the agent loop's boundaries, the outcomes, and `app.steer` end to end. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/steer-*.test.ts",
      // #1604: an erased tree's clearSteer refused, naming its writer
      "tests/infrastructure/erased-marks-stores.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
      "tests/graph/agent-loop/steer-delivery.test.ts",
      "tests/app/steer*.test.ts",
      // #1614: steer with `unpause` on an Ingress instance
      "tests/app/ingress-controls.test.ts",
    ],
  },
});
