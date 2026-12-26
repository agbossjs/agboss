import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `fencing-effects-protocol` (split from `fencing-effects`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    env: { AGBOSS_MUTATION_EXPLORER_DEPTH: "9" },
    include: [
      "tests/app/outbound-call*.test.ts",
      "tests/app/unknown-call-*.test.ts",
      "tests/app/{execution-fence*,fenced-effect*,finished-work-takeover,held-lease*,lease-*,outbound-call*,unknown-call-*,outbound-calls-read,pending-calls-paging,fingerprint-required}.test.ts",
      "tests/app/{idempotency-*,stop,cancel-tree-units,cancel-requests-units,unwinding-takeover-units}.test.ts",
      "tests/application/{store-descriptor,key-fields}.test.ts",
      "tests/core/defined-of.test.ts",
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/erased-marks-stores.test.ts",
      "tests/infrastructure/outbound-call-actors.test.ts",
      "tests/infrastructure/pause-fence-units.test.ts",
      "tests/infrastructure/sqlite/sqlite-hold-same-tick.test.ts",
      "tests/infrastructure/sqlite/{sqlite-fenced-effect,sqlite-fencing-edges,sqlite-run-once-hold}.test.ts",
      "tests/infrastructure/steer-fence-stores.test.ts",
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/tree-fence-stores.test.ts",
      "tests/infrastructure/{framework-hold-stores,framework-hold-edges,execution-hold}.test.ts",
      "tests/infrastructure/{in-memory-fenced-effect*,lease-fencing,lease-supersede,execution-lease-*-bites,store-conformance.in-memory,fenced-key-helpers,outbound-call-naive-store,system-clock,lazy-loads,live-lease-sqlite,in-memory-store-edges,fenced-effect-join-fingerprint,minted-id-key-text,repeated-execution-id,execution-ids,execution-id-store-token,fence-fingerprint,outbound-call-pages}.test.ts",
      "tests/infrastructure/{reclaim-pause-fence,cluster-lease}.test.ts",
      "tests/properties/*.property.test.ts",
      "tests/turns/minted-thread-exhausted.test.ts",
    ],
  },
});
