import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the root queue (#1614, shard `root-queue` of `stryker.config.mjs`): `app.enqueue` and
 * `app.enqueueResume` on the in-memory and SQLite stores, the worker that claims and runs a queued root, the sealed payload,
 * the cancel and the erasure of a queued root, the roles, and the published store contract on both stores. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/app/enqueue*.test.ts",
      "tests/app/root-worker*.test.ts",
      "tests/app/root-queue-payload.test.ts",
      "tests/app/root-queue-retention.test.ts",
      "tests/resume/enqueue-build-gate.test.ts",
      "tests/app/execution-roles.test.ts",
      "tests/app/execution-role-units.test.ts",
      "tests/app/resume-first-phase.test.ts",
      "tests/app/resume-calls-units.test.ts",
      "tests/a2a/enqueued-task-units.test.ts",
      "tests/a2a/ingress-task-enqueue.test.ts",
      "tests/a2a/ingress-task-resumed.test.ts",
      "tests/app/root-start-slow-store.test.ts",
      "tests/app/ingress-controls.test.ts",
      "tests/app/cancel-tree-units.test.ts",
      "tests/app/cancel-queued-units.test.ts",
      "tests/app/cancel-claimed-roots.test.ts",
      "tests/app/withdrawn-root-trace.test.ts",
      "tests/app/root-leftovers.test.ts",
      "tests/app/cancel-thread-scope.test.ts",
      "tests/app/cancel-queued-codec.test.ts",
      "tests/app/root-worker-undecodable.test.ts",
      "tests/infrastructure/root-claim-codecs.test.ts",
      "tests/app/root-skips.test.ts",
      "tests/app/queued-unreadable.test.ts",
      // #1895: a worker that dies while it opens the payload, or before the root's first checkpoint
      "tests/app/takeover-{payload,unbegun}.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      "tests/app/interrupt-thread-units.test.ts",
      "tests/infrastructure/root-queue-erasure.test.ts",
      // #1614: the sweep erases what an erasure had left
      "tests/infrastructure/erased-trees-finished.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
    ],
  },
});
