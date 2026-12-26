import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `keys-and-calls-idempotency` (split from `keys-and-calls`). One process, no sockets.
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
      "tests/app/dry-run-isolation.test.ts",
      "tests/app/settle-outbound-call{,-app}.test.ts",
      "tests/app/settle-price-booking.test.ts",
      "tests/app/unknown-call-{hold,kept-units}.test.ts",
      "tests/app/{business-key*,key-text*,*-key-text*,fenced-effect*,outbound-call*,outbound-calls-read,fingerprint-required,idempotency-key-rotation,pending-calls-paging}.test.ts",
      "tests/app/{idempotency-*,action-timeout}.test.ts",
      "tests/application/key-fields.test.ts",
      "tests/application/pending-call-look.test.ts",
      "tests/core/diagnostics/*.test.ts",
      "tests/core/errors-units.test.ts",
      "tests/errors/async-rejects.test.ts",
      "tests/graph/budget-loop-model-calls.test.ts",
      "tests/infrastructure/lease-fencing.test.ts",
      "tests/infrastructure/sqlite/stored-not-json-sites.test.ts",
      "tests/infrastructure/sqlite/stored-wrong-json-sites.test.ts",
      "tests/infrastructure/{key-text*,fenced-key-helpers,fenced-key-identity,fenced-key-errors,minted-id-key-text,fenced-effect-join-fingerprint,outbound-call-naive-store,store-conformance.in-memory,in-memory-store-edges}.test.ts",
      "tests/properties/*.property.test.ts",
    ],
  },
});
