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
      "tests/app/fenced-effects.test.ts",
      "tests/app/idempotency-fenced.test.ts",
      "tests/app/idempotency-guards.test.ts",
      "tests/app/outbound-call-attempt-units.test.ts",
      "tests/app/outbound-call-idempotency-options-units.test.ts",
      "tests/app/outbound-call-units.test.ts",
      "tests/app/outbound-call*.test.ts",
      "tests/app/unknown-call-*.test.ts",
    ],
  },
});
