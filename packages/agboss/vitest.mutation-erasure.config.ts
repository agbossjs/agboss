import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the erasure files (#1471, shard `erasure` of `stryker.config.mjs`): the lease store's job
 * and block state, the tombstones of the fenced effects and the outbound calls, and `app.eraseData` end to end on the
 * in-memory stores. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/fence-gc-units.test.ts",
      "tests/infrastructure/sqlite/sqlite-tree-probe.test.ts",
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/erasure-late-race.test.ts",
      "tests/app/erase-*.test.ts",
      // #1614: the erasure of queued roots, and of an Ingress instance that only opens the job
      "tests/app/{enqueue-erasure,ingress-controls}.test.ts",
      "tests/infrastructure/root-queue-erasure.test.ts",
      "tests/rag/erase-rag*.test.ts",
      "tests/pii/key-hierarchy.test.ts",
      "tests/resume/build-commands.test.ts",
      "tests/infrastructure/data-map.test.ts",
      "tests/infrastructure/actor-*.test.ts",
      "tests/infrastructure/outbound-call-actors.test.ts",
      "tests/infrastructure/erase*.test.ts",
      "tests/infrastructure/erasure-*.test.ts",
      "tests/infrastructure/turn-store-erase.test.ts",
      "tests/infrastructure/pause-actors-in-memory.test.ts",
      // a store's erasure waits for another process's lock, then runs once (served, never `database is locked`)
      "tests/infrastructure/sqlite/sqlite-write-lock-wait.test.ts",
      "tests/run/new-run-id.test.ts",
      // #1529: an erased tree's pending directive goes, on both lease stores
      "tests/infrastructure/steer-fence-stores.test.ts",
      // #1613: the streams of an execution tree go with their owner, thread or tenant, on both stores
      "tests/execution-stream/stream-erasure-by-root.test.ts",
      // #1661: the ended trees a lease store drops (its erasure leases are what the sweep calls)
      "tests/infrastructure/ended-tree-gc.test.ts",
    ],
    exclude: ["tests/app/erase-kill.test.ts"],
  },
});
