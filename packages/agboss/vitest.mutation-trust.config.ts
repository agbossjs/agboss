import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the trust files (#1466, #1467, shard `trust` of `stryker.config.mjs`): the approval
 * ledger and its states, the signers' registry, SSHSIG, the canonical form, the protected surfaces, the intent changes (#1449) and what
 * the policy walk accepts. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/trust/*.test.ts",
      "tests/eval/surface*.test.ts",
      "tests/eval/judge-model.test.ts",
      "tests/eval/intent-*.test.ts",
      // #1558: the eval-triage evidence of an intent change and its bounds
      "tests/eval/intent/*.test.ts",
      "tests/eval/failure-attribution.test.ts",
      "tests/eval/drift-*.test.ts",
    ],
  },
});
