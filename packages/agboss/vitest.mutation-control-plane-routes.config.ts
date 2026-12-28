import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `control-plane-routes` (split from `control-plane`, #1609): the routes, mutation
 * input, change application, and `made-change.ts`. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/core/made-change.test.ts",
      "tests/http/control-plane/{change-application,change-audit,change-guards,change-late,change-masks,change-outcome,erase-selection,experiments-routes,experiments-routes-change,experiments-routes-stores,listener-actor-key,listener-admission,listener-change,listener-erase,listener-read,listener-sse,listener-target,pause-assigned,pause-caller,records-not-kept,reflection-routes,routes-handlers-units,routes-schedules,routes-units}.test.ts",
    ],
  },
});
