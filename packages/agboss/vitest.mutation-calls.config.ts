import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the business-key identity and the outbound call's runtime (#626, shard
 * `keys-and-calls` of `stryker.config.mjs`): the key's text rules and fingerprints, the business
 * keys, the outbound calls' sends, joins, endings and reads, the store conformance in memory and the
 * properties. One process, no nested vitest and no pods.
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
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/app/outbound-call-keys.test.ts",
      // #1620: a dry run answers the Idempotency calls itself
      "tests/app/dry-run-isolation.test.ts",
      // #1166: a stored text that is no JSON is the coded unreadable refusal, at every site
      "tests/infrastructure/sqlite/stored-not-json-sites.test.ts",
      "tests/infrastructure/sqlite/stored-wrong-json-sites.test.ts",
      "tests/app/{business-key*,key-text*,*-key-text*,fenced-effect*,outbound-call*,outbound-calls-read,fingerprint-required,idempotency-key-rotation,pending-calls-paging}.test.ts",
      "tests/infrastructure/{key-text*,fenced-key-helpers,fenced-key-identity,fenced-key-errors,minted-id-key-text,fenced-effect-join-fingerprint,outbound-call-naive-store,store-conformance.in-memory,in-memory-store-edges}.test.ts",
      // #1843: an operator settles a call; the log says that one waits
      "tests/app/settle-outbound-call{,-app}.test.ts",
      "tests/app/unknown-call-{hold,kept-units}.test.ts",
      "tests/application/pending-call-look.test.ts",
      // #825: who reaches a writer of business keys, as the assembly rule names it
      "tests/application/key-fields.test.ts",
      // the framework's errors and the wording of the key text rules (src/core/errors.ts is mutated whole)
      "tests/core/errors-units.test.ts",
      "tests/properties/*.property.test.ts",
      // #1356: the call ids' other tests
      "tests/infrastructure/lease-fencing.test.ts",
      "tests/graph/budget-loop-model-calls.test.ts",
      // #1356: Idempotency's own tests, the async rejections, the errors' report members
      "tests/app/{idempotency-*,action-timeout}.test.ts",
      "tests/errors/async-rejects.test.ts",
      "tests/core/diagnostics/*.test.ts",
    ],
  },
});
