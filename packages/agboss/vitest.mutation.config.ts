import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the fencing modules (#533 item 3): the fence, the held lease, the
 * leases, the fenced effect and the outbound call's protocol and stores — in memory, one process,
 * no nested vitest and no pods, so a mutant's run stays short. `stryker.config.mjs` names the
 * modules it mutates, in two shards over these tests (`fencing` and `fencing-effects`, #1242);
 * `npm run test:mutation` runs it.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    // #1242: the in-memory explorer one step less deep than the regular suite's 10 (see the test)
    env: { AGBOSS_MUTATION_EXPLORER_DEPTH: "9" },
    include: [
      // #1843: the operator who settled a call, anonymised
      "tests/infrastructure/outbound-call-actors.test.ts",
      "tests/app/{execution-fence*,fenced-effect*,finished-work-takeover,held-lease*,lease-*,outbound-call*,unknown-call-*,outbound-calls-read,pending-calls-paging,fingerprint-required}.test.ts",
      "tests/infrastructure/{in-memory-fenced-effect*,lease-fencing,lease-supersede,execution-lease-*-bites,store-conformance.in-memory,fenced-key-helpers,outbound-call-naive-store,system-clock,lazy-loads,live-lease-sqlite,in-memory-store-edges,fenced-effect-join-fingerprint,minted-id-key-text,repeated-execution-id,execution-ids,execution-id-store-token,fence-fingerprint,outbound-call-pages}.test.ts",
      "tests/application/{store-descriptor,key-fields}.test.ts",
      "tests/properties/*.property.test.ts",
      "tests/turns/minted-thread-exhausted.test.ts",
      "tests/core/defined-of.test.ts",
      // #1356: tests that run files the shards mutate and sat outside their include list
      "tests/infrastructure/pause-fence-units.test.ts",
      // #1336: the tree-fence row, apart from the lease row, on both stores
      "tests/infrastructure/tree-fence-stores.test.ts",
      // #1689 review: a collected tree's marks — cancel, stop, pause — write no fence row (the GC of fence rows' contract)
      "tests/infrastructure/ended-tree-contract.test.ts",
      // #1689: the in-memory fencing stores' tree-data probes
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/sqlite/sqlite-hold-same-tick.test.ts",
      "tests/app/{idempotency-*,stop,cancel-tree-units,cancel-requests-units,unwinding-takeover-units}.test.ts",
      "tests/infrastructure/{reclaim-pause-fence,cluster-lease}.test.ts",
      "tests/infrastructure/sqlite/{sqlite-fenced-effect,sqlite-fencing-edges,sqlite-run-once-hold}.test.ts",
      // #1458: the framework's hold on both tree-fence rows, through the lease contract
      "tests/infrastructure/{framework-hold-stores,framework-hold-edges,execution-hold}.test.ts",
      // #1529: an operator's pending directive on both tree-fence rows, through the lease contract
      "tests/infrastructure/steer-fence-stores.test.ts",
      // #1604: an erased tree's marks refused on both tree-fence rows, through the lease contract
      "tests/infrastructure/erased-marks-stores.test.ts",
    ],
  },
});
