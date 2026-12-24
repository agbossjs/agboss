import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the SQLite fencing stores (#626, shard `sqlite-stores` of
 * `stryker.config.mjs`): the store conformance on two connections to one file — every contract
 * and the interleavings —, the stores' own edges, and the fence, the fenced effect and the outbound
 * call run on them. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1843: the operator who settled a call, anonymised
      "tests/infrastructure/outbound-call-actors.test.ts",
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      // #1689: the GC of fence rows on SQLite — a collected tree's marks write no fence row
      "tests/infrastructure/ended-tree-contract.test.ts",
      // #1689 re-review: the cluster's mirror of a swept key (sqlite-gate)
      "tests/infrastructure/ended-tree-gc.test.ts",
      // #1166: a stored text that is no JSON is the coded unreadable refusal, at every site
      "tests/infrastructure/sqlite/stored-not-json-sites.test.ts",
      "tests/infrastructure/sqlite/stored-wrong-json-sites.test.ts",
      "tests/infrastructure/{fence-fingerprint,store-conformance.sqlite,live-lease-sqlite,repeated-execution-id.sqlite,in-memory-fenced-effect-edges,execution-lease-*-bites}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-fencing-edges,sqlite-fenced-effect,sqlite-run-once-hold,sqlite-lock-wait,sqlite-clean-retry,sqlite-finished-leases,sqlite-instances,sqlite-tenants,sqlite-persistence,sqlite-remote-children,subclass,sqlite-schema-version}.test.ts",
      // #1356: the behavioral tests that kill the mutants of the four sqlite shards
      "tests/infrastructure/sqlite/mutation-1356-sqlite-*.test.ts",
      "tests/infrastructure/pause-fence-units.test.ts",
      // #1555: the queue's wake-up across connections of one file (the two-process test runs in the unit project)
      "tests/infrastructure/sqlite/sqlite-child-queue-watch.test.ts",
      // #1471: the outbound-call tombstone and the erasure surface of the call stores
      "tests/infrastructure/erase-tombstones.test.ts",
      // #1471 D25: each store names its writer in the refusal of a write after an erasure
      "tests/infrastructure/erasure-late-writes.test.ts",
      "tests/infrastructure/sqlite/mutation-1471-calls-erasure.test.ts",
      // #1336: the tree-fence row, apart from the lease row, on both stores
      "tests/infrastructure/tree-fence-stores.test.ts",
      // the open of a database: its path, its pragmas in order, the busy timeout last
      "tests/infrastructure/sqlite/sqlite-connection-units.test.ts",
      // #998: the files it creates are private (real file system)
      "tests/infrastructure/sqlite/sqlite-private-files.test.ts",
      // #1321e: the cluster lease mirror, on the in-memory pair and on SQLite
      "tests/infrastructure/cluster-lease.test.ts",
      // #1601: an erased tree leaves no free text in the cluster, the database first
      "tests/infrastructure/cluster-lease-erasure.test.ts",
      // #1529: the directive's operations handed to the database as they are
      "tests/infrastructure/cluster-steer.test.ts",
      // #1604: an erased tree's marks refused on both tree-fence rows, through the lease contract
      "tests/infrastructure/erased-marks-stores.test.ts",
      // #1529: a 0.1.2 file gains pending_steer at open, by its shape
      "tests/infrastructure/sqlite/sqlite-schema-migration.test.ts",
      "tests/application/cluster-fence-pairing.test.ts",
      "tests/app/{execution-fence-stores,fenced-effect-sqlite,outbound-call-sqlite,held-lease-fence,held-lease-edges,lease-skew,lease-skew-charge}.test.ts",
    ],
  },
});
