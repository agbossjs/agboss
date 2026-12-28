import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `unwind-launch` (split from `unwind-steps`, #1609). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/compensation/*-units.test.ts",
      "tests/app/finish-check-units.test.ts",
      "tests/app/remote-effects.test.ts",
      "tests/app/step-loss-maker.test.ts",
      "tests/app/step-loss-units.test.ts",
      "tests/app/{compensation-*,kept-undo-*,undo-*,action-fence,child-failure-once,*end-once*,finished-work*,error-class-route,zombie-evidence,cancel*,execution-fence}.test.ts",
      "tests/app/{held-undo,held-undo-units,kept-entries,kept-entries-units}.test.ts",
      "tests/app/{unknown-call-cancel,unknown-call-undo,owed-undo-calls,owed-undo-crash,owed-undo-crash.sqlite}.test.ts",
      "tests/app/{unwinding-takeover-units,tree-unwind-units,undos-before-end-units,late-undo-last-look}.test.ts",
      "tests/budgets/{held-undo,held-branch,exemption-scope}.test.ts",
      "tests/errors/recorded-error.test.ts",
      "tests/flow/runtime/held-undo.test.ts",
      "tests/flow/runtime/{compensation-*,on-error,child-failure,launch-failure,in-parallel,for-each-item,action-errors,*-units}.test.ts",
      "tests/flow/runtime/{quorum-undo,child-undo,child-undo-recovery}.test.ts",
      "tests/infrastructure/{sqlite/sqlite-unwind,execution-lease-retire-bites}.test.ts",
      "tests/app/{ended-tree-units,fence-checkpoint-hold-units,held-stop-during-undo,late-write-failures,take-end-units,unwind-stop-mixed,yielded-undo}.test.ts",
      "tests/flow/runtime/budget-flow-visit.test.ts",
      "tests/sweep-1366h/flow/join-failure-ledger.test.ts",
    ],
  },
});
