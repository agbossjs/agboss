import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `unwind-launch` (split from `unwind-steps`, #1609). One process, no sockets.
 * Listed are the tests that kill a mutant of any `unwind-*` shard, the same in each: with every test of the area the first run,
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
      "tests/app/{cancel-cut-units,cancel-queued-child-wait,cancel-tree-units,cancel-without-row}.test.ts",
      "tests/app/{end-once-matrix.durable,finish-check-units,held-undo-units,held-undo}.test.ts",
      "tests/app/{kept-entries-units,kept-entries,kept-undo-record,owed-undo-calls}.test.ts",
      "tests/app/{owed-undo-crash.sqlite,remote-effects,step-loss-maker,step-loss-units}.test.ts",
      "tests/app/{tree-unwind-units,undo-business-key,undo-child-tree,undo-failure-told}.test.ts",
      "tests/app/{undo-for-undo-units,undo-of-its-tree,undo-older-row,undo-once.matrix,undo-owner}.test.ts",
      "tests/app/{undo-rerun-outcome,undo-two-leases,undos-before-end-units,unknown-call-cancel}.test.ts",
      "tests/app/{unknown-call-undo,unwind-stop-mixed,unwinding-takeover-units}.test.ts",
      "tests/app/compensation/{after-undo-look-units,begun-parts-units,calls-left-and-told-units}.test.ts",
      "tests/app/compensation/{cut-off-steps-units,finish-and-site-units,owed-undos-units}.test.ts",
      "tests/app/compensation/{recorded-calls-units,root-losses-units,root-unwind-units}.test.ts",
      "tests/app/compensation/{tree-undo-sites-units,tree-unwind-state-units,undone-in-full-units}.test.ts",
      "tests/flow/runtime/{bound-failure-units,bound-visit-units,branch-loss-units}.test.ts",
      "tests/flow/runtime/{branch-skip-records-units,branch-skip-units,budget-flow-visit}.test.ts",
      "tests/flow/runtime/{cancel-x-branch-end-units,child-undo-recovery,child-undo}.test.ts",
      "tests/flow/runtime/{child-unwind-units,compensation-join,compensation-repeated-action}.test.ts",
      "tests/flow/runtime/{completed-step-units,for-each-item,held-entries-more-units}.test.ts",
      "tests/flow/runtime/{held-entries-units,held-on-error-units,held-undo,in-parallel}.test.ts",
      "tests/flow/runtime/{items-limit-units,join-held-site-units,join-unwind-units}.test.ts",
      "tests/flow/runtime/{ledger-branch-units,money-runtime-spend-units,money-runtime-units}.test.ts",
      "tests/flow/runtime/{step-error-undo-units,undo-entries-units,undo-units,unwind-edges-units}.test.ts",
      "tests/flow/runtime/{unwind-settle-units,unwind-steps-units,unwind-units,visit-handled-units}.test.ts",
    ],
  },
});
