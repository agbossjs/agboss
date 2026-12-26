import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `keys-and-calls-settle` (split from `keys-and-calls`). One process, no sockets.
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
      "tests/app/outbound-call-attempt-units.test.ts",
      "tests/app/settle-outbound-call-app.test.ts",
      "tests/app/settle-outbound-call.test.ts",
      "tests/app/unknown-call-hold.test.ts",
      "tests/app/unknown-call-kept-units.test.ts",
      "tests/application/pending-call-look.test.ts",
    ],
  },
});
