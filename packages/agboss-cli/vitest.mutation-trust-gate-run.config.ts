import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the gate's run, the eval stage and the holdout (#1464, #1468, shard `trust-gate-run` of `stryker-shards.mjs`).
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
      "tests/cli/{gate,gate-build,gate-tests,gate-cassettes,gate-supply-chain,check,holds}.test.ts",
      "tests/cli/gate-pr*.test.ts",
      "tests/cli/gate-spec*.test.ts",
      "tests/cli/gate-handler*.test.ts",
      "tests/cli/check-retention-units*.test.ts",
      "tests/cli/check-model-pins*.test.ts",
      "tests/cli/gate-check-units*.test.ts",
      "tests/cli/gate-run-units*.test.ts",
      "tests/cli/gate-build-units*.test.ts",
      "tests/cli/gate-tests-units*.test.ts",
      "tests/cli/gate-supply-chain-units*.test.ts",
      "tests/cli/gate-stop*.test.ts",
      "tests/cli/gate-eval*.test.ts",
      "tests/cli/gate-summary.test.ts",
      "tests/cli/gate-verdicts.test.ts",
      "tests/eval/drift-cli.test.ts",
      "tests/cli/holdout*.test.ts",
      "tests/eval/holdout*.test.ts",
      "tests/eval/judge-gate-exit-codes.test.ts",
      "tests/eval/judge-gate-cli*.test.ts",
      "tests/eval/certify-cli-units.test.ts",
      "tests/build-certificates.test.ts",
      "tests/eval/run-all*.test.ts",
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
