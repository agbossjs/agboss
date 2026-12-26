import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the money rules of the flow runtime (#1356, shard `money-runtime` of
 * `stryker.config.mjs`): which visits the budgets check, a service's and a router's spend counted at once, a
 * child's own spend and its failure, the ledger ids of lost passes, the spend a failure carries and a paused
 * run's spend. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/runtime/money-runtime-units.test.ts",
      // what a failed step spent (#899)
      "tests/flow/runtime/carried-spend.test.ts",
      "tests/flow/runtime/held-spend.test.ts",
      "tests/graph/agent-loop/tool-failure.test.ts",
      "tests/files/failed-step-spend.test.ts",
      "tests/files/masked-tool-spend.test.ts",
      "tests/flow/runtime/shared-error.test.ts",
      "tests/app/history-end.test.ts",
      // what a stopped pass spent and no state holds (#1872)
      "tests/finops/pass-spend.test.ts",
      "tests/finops/lost-spend.test.ts",
      "tests/finops/cancelled-spend.test.ts",
      "tests/finops/cancelled-check-spend.test.ts",
      "tests/finops/handed-over-spend.test.ts",
      "tests/finops/held-spend.test.ts",
      "tests/finops/resting-spend.test.ts",
      // #1689: a heavy field is a summary in what an observer keeps, whole in the run
      "tests/dto/observability-summary.test.ts",
      "tests/dto/observability-summary-corners.test.ts",
      "tests/flow/runtime/money-runtime-side-path.test.ts",
      "tests/flow/runtime/money-runtime-router.test.ts",
      "tests/flow/runtime/money-runtime-execute.test.ts",
      "tests/flow/runtime/money-runtime-records.test.ts",
      "tests/run/money-runtime-paused.test.ts",
      // a limit that is no count is a bound of 0 (#1373)
      "tests/graph/count-limit.test.ts",
      "tests/flow/runtime/money-runtime-spend-units.test.ts",
      "tests/errors/recorded-error.test.ts",
      "tests/finops/lost-passes.test.ts",
      // the spend of the loops a pause leaves, found in the checkpoints of a run that waits (src/run/paused.ts)
      "tests/pause.test.ts",
      "tests/run/ledger-run-finish.test.ts",
      // the failure a run had before an `Immediate` pause aborted it (src/flow/runtime/run-failure.ts, #1700)
      "tests/flow/runtime/run-failure-units.test.ts",
      "tests/app/pause-failed-step.test.ts",
      // an A2A peer's contract DTOs masked in the kept records (src/flow/runtime/child-own.ts)
      "tests/app/{history-sensitive-calls,history-peer-sensitive,history-peer-overlap}.test.ts",
      "tests/pii/record-dtos.test.ts",
    ],
  },
});
