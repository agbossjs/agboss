import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `unwind-state` (split from `unwind`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/cancel-before-record.test.ts",
      "tests/app/cancel-bound-units.test.ts",
      "tests/app/cancel-fence.test.ts",
      "tests/app/cancel-parked-sweep.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/cancel-remote-units.test.ts",
      "tests/app/cancel-requests-units.test.ts",
      "tests/app/cancel-tree-units.test.ts",
      "tests/app/cancel-watch-units.test.ts",
      "tests/app/cancel-x-pause-expiry-units.test.ts",
      "tests/app/cancel-x-runs-units.test.ts",
      "tests/app/cancelled-output.test.ts",
      "tests/app/compensation/root-unwind-units.test.ts",
      "tests/app/compensation/tree-undo-sites-units.test.ts",
      "tests/app/held-undo-units.test.ts",
      "tests/app/held-undo.test.ts",
      "tests/app/kept-entries-units.test.ts",
      "tests/app/kept-entries.test.ts",
      "tests/app/owed-undo-calls.test.ts",
      "tests/app/tree-unwind-units.test.ts",
      "tests/app/undo-failure-told.test.ts",
      "tests/app/undo-once.matrix.test.ts",
      "tests/app/undo-pause-window.test.ts",
      "tests/app/undo-rerun-outcome.test.ts",
      "tests/app/unknown-call-cancel.test.ts",
      "tests/app/unknown-call-undo.test.ts",
      "tests/app/unwinding-takeover-units.test.ts",
      "tests/flow/runtime/child-unwind-units.test.ts",
      "tests/flow/runtime/durable-order-units.test.ts",
      "tests/flow/runtime/held-undo-units.test.ts",
      "tests/flow/runtime/join-unwind-units.test.ts",
      "tests/flow/runtime/ledger-branch-units.test.ts",
      "tests/flow/runtime/step-error-undo-units.test.ts",
      "tests/flow/runtime/unwind-stopped-units.test.ts",
      "tests/flow/runtime/unwind-units.test.ts",
      "tests/flow/runtime/visit-handled-units.test.ts",
    ],
  },
});
