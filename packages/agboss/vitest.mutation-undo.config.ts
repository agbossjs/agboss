import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on undo (#633, shards `undo` and `unwind` of `stryker.config.mjs`): the
 * compensation runtime's entries, marks and unwinds, a failed join's undo, the undo matrices, an
 * undo a takeover or a cancel finishes, an undo the budget holds. One process, no nested vitest and
 * no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/flow/runtime/{compensation-*,on-error,child-failure,launch-failure,in-parallel,for-each-item,action-errors,*-units}.test.ts",
      // #1281b: a quorum's excluded branches, a child's undo moved up to its parent
      "tests/flow/runtime/{quorum-undo,child-undo,child-undo-recovery}.test.ts",
      // #1281: a launch's failure undoes the branch's entries and what an earlier child held
      "tests/flow/runtime/held-undo.test.ts",
      "tests/app/compensation/*-units.test.ts",
      "tests/app/{unwinding-takeover-units,tree-unwind-units}.test.ts",
      "tests/app/{compensation-*,kept-undo-*,undo-*,action-fence,child-failure-once,*end-once*,finished-work*,error-class-route,zombie-evidence,cancel*,execution-fence}.test.ts",
      // #1763: an undo that cannot go on holds its tree
      "tests/app/{held-undo,held-undo-units,kept-entries,kept-entries-units}.test.ts",
      // #1850: the effects of unknown outcome a tree is held for
      "tests/app/remote-effects.test.ts",
      // #1843: a cancel over calls of unknown outcome, and the undo of one carried out after all
      "tests/app/{unknown-call-cancel,unknown-call-undo,owed-undo-calls,owed-undo-crash,owed-undo-crash.sqlite}.test.ts",
      "tests/budgets/{held-undo,held-branch,exemption-scope}.test.ts",
      "tests/infrastructure/{sqlite/sqlite-unwind,execution-lease-retire-bites}.test.ts",
      "tests/errors/recorded-error.test.ts",
      // #1356: the held error's join-failure ledger
      "tests/sweep-1366h/flow/join-failure-ledger.test.ts",
    ],
  },
});
