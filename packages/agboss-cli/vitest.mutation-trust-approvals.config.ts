import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the approvals' commands (#1467, shard `trust-approvals` of `stryker-shards.mjs`).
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
      "tests/cli/{approve,eval-intent}.test.ts",
      "tests/eval/{intent-attribution,intent-attribution-units,find-provenance,judge-gate-exit-codes,migrate-cases,judge-fixtures-cli,judge-fixtures-cli-units,seed-judge-cli-units,variants-cli-units,calibrate-cli-units}.test.ts",
      "tests/cli/eval*.test.ts",
      "tests/eval/application-identity*.test.ts",
      "tests/eval/approve-units.test.ts",
      "tests/eval/approve-intent.test.ts",
      "tests/eval/approve-items.test.ts",
      "tests/eval/approve-scope.test.ts",
      "tests/eval/base-suite-nodes.test.ts",
      "tests/eval/approve-analysis-units.test.ts",
      "tests/eval/approve-cli-units.test.ts",
      "tests/eval/approve-waiver-units.test.ts",
      "tests/eval/deprecate-cli-units.test.ts",
      "tests/eval/review-cli-units.test.ts",
      "tests/eval/find-provenance-units.test.ts",
      "tests/eval/surfaces-cli-units.test.ts",
      "tests/eval/target-identity.test.ts",
      "tests/eval/suite-surfaces-units.test.ts",
      "tests/eval/signers-pin-units.test.ts",
      "tests/eval/intent-files-seal.test.ts",
      "tests/eval/intent-files-order.test.ts",
      "tests/eval/migrate-cases-transform-units.test.ts",
      "tests/eval/migrate-cases-holdout-units.test.ts",
      "tests/eval/migrate-cases-files-units.test.ts",
      "tests/eval/migrate-cases-files-race.test.ts",
      "tests/cli/{approve-waiver,signers,trust-commands-inprocess}.test.ts",
    ],
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { requireAssertions: true },
    setupFiles: [
      `${framework}testing/setup.ts`,
      new URL("../agboss/tests/setup/private-tmpdir.ts", import.meta.url).pathname,
      new URL("./tests/isolate-config.ts", import.meta.url).pathname,
    ],
  },
});
