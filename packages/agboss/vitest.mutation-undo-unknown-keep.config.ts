import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `undo-unknown-keep` (split from `undo-unknown`, #1609). One process, no sockets.
 * Listed are the tests that kill a mutant of any `undo-*` shard, the same in each: with every test of the area the first run,
 * in one worker, came near Stryker's limit of 10 min (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{cancel-other-workflow,cancel-queued-child-wait,cancel-resting-sweep.sqlite}.test.ts",
      "tests/app/{compensation-recovery,end-once-matrix.durable,held-undo,kept-entries-units}.test.ts",
      "tests/app/{kept-undo-record,owed-undo-crash.sqlite,remote-effects,undo-child-tree}.test.ts",
      "tests/app/{undo-failure-told,undo-fence,undo-of-its-tree,undo-once.matrix}.test.ts",
      "tests/app/{undo-outbound-masked,undo-owner,unknown-call-cancel,unknown-call-undo}.test.ts",
      "tests/app/{unwinding-takeover-units,worker-registry-1934}.test.ts",
      "tests/app/compensation/{finish-and-site-units,root-losses-units}.test.ts",
      "tests/budgets/held-undo.test.ts",
      "tests/flow/runtime/{checkpoint-entries-units,child-unwind-units,compensation-checkpoint}.test.ts",
      "tests/flow/runtime/{compensation-join,compensation-lazy-race,compensation-marks-units}.test.ts",
      "tests/flow/runtime/{compensation-marks,compensation-records,compensation-registry-units}.test.ts",
      "tests/flow/runtime/{compensation-unknown-effects-units,compensation-unwind}.test.ts",
      "tests/flow/runtime/{completed-step-units,durable-order-claims-units,durable-order-units}.test.ts",
      "tests/flow/runtime/{given-up-units,held-undo-units,ledger-branch-units}.test.ts",
      "tests/flow/runtime/{money-runtime-spend-units,money-runtime-units,undo-entries-units}.test.ts",
      "tests/flow/runtime/{undo-units,unwind-units,visit-entries-units}.test.ts",
    ],
  },
});
