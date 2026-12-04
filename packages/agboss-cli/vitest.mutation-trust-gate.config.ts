import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the gate's run and the approvals' commands (#1485, shard `trust-gate` of `stryker-shards.mjs`).
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@agboss\/fixtures\/(.*)$/, replacement: `${fixtures}$1` },
      { find: /^@agboss\/core$/, replacement: `${framework}index.ts` },
      { find: /^@agboss\/core\/testing\/setup$/, replacement: `${framework}testing/setup.ts` },
      { find: /^@agboss\/core\/internal$/, replacement: `${framework}internal.ts` },
      { find: /^@agboss\/core\/([\w-]+)$/, replacement: `${framework}$1/index.ts` },
    ],
  },
  test: {
    include: [
      "tests/cli/{gate,gate-build,gate-tests,gate-cassettes,gate-supply-chain,approve,eval-intent,check,holds}.test.ts",
      "tests/eval/{intent-attribution,find-provenance,judge-gate-exit-codes,migrate-cases}.test.ts",
      "tests/cli/eval-migrate-cases.test.ts",
      "tests/cli/{approve-waiver,signers,trust-commands-inprocess}.test.ts",
      "tests/cli/gate-pr*.test.ts",
      "tests/cli/gate-eval*.test.ts",
      // #1468: the holdout in custody, with real `ssh-keygen` signatures from keys made for the test
      "tests/cli/holdout*.test.ts",
      "tests/eval/holdout*.test.ts",
    ],
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { requireAssertions: true },
    setupFiles: [`${framework}testing/setup.ts`],
  },
});
