import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `fencing-effects-protocol` (split from `fencing-effects`). One process, no sockets.
 * Listed are the tests that kill a mutant of any `fencing-effects-*` shard, the same in each: with every test of the area the first run,
 * in one worker, came near Stryker's limit of 10 min (#1609).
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
      "tests/app/{fenced-effect-evidence,fenced-effect-observed,fenced-effect-sqlite}.test.ts",
      "tests/app/{fingerprint-required,idempotency-key-rotation,idempotency-scope}.test.ts",
      "tests/app/{idempotency-timeout,idempotency-wire-key,lease-releases-units}.test.ts",
      "tests/app/{outbound-call-ambiguous,outbound-call-answered,outbound-call-attempt-units}.test.ts",
      "tests/app/{outbound-call-bound,outbound-call-claim-price,outbound-call-contract}.test.ts",
      "tests/app/{outbound-call-cost-units,outbound-call-default-hold,outbound-call-errors}.test.ts",
      "tests/app/{outbound-call-events,outbound-call-idempotency-options-units}.test.ts",
      "tests/app/{outbound-call-key-age,outbound-call-keys-units,outbound-call-masking}.test.ts",
      "tests/app/{outbound-call-moves,outbound-call-protocol-edges,outbound-call-protocol}.test.ts",
      "tests/app/{outbound-call-race,outbound-call-rereview,outbound-call-reservation-1843}.test.ts",
      "tests/app/{outbound-call-review,outbound-call-sealing,outbound-call-sqlite}.test.ts",
      "tests/app/{outbound-call-unknown-edges,outbound-call-window,pending-calls-paging}.test.ts",
      "tests/app/{unknown-call-asked,unknown-call-cancel,unknown-call-hold,unknown-call-kept-units}.test.ts",
      "tests/app/unknown-call-undo.test.ts",
      "tests/application/{key-fields,store-descriptor}.test.ts",
      "tests/infrastructure/{fence-fingerprint,in-memory-fenced-effect-edges}.test.ts",
      "tests/infrastructure/{in-memory-fenced-effect,in-memory-store-edges,outbound-call-actors}.test.ts",
      "tests/infrastructure/{outbound-call-naive-store,outbound-call-pages}.test.ts",
      "tests/infrastructure/{store-conformance.in-memory,tree-data-probe-contract}.test.ts",
      "tests/infrastructure/tree-fence-stores.test.ts",
    ],
  },
});
