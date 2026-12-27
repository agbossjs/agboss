import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on check, PR approvals, model pins, retention, build, tests, supply-chain, and gate command
 * spec (#1464, shard `trust-gate-run-checks` of `stryker-shards.mjs`).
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
      "tests/build-certificates.test.ts",
      "tests/cli/{gate,gate-build,gate-tests,gate-cassettes,gate-supply-chain,check}.test.ts",
      "tests/cli/check-model-pins*.test.ts",
      "tests/cli/check-retention-units*.test.ts",
      "tests/cli/gate-build-units*.test.ts",
      "tests/cli/gate-check-units*.test.ts",
      "tests/cli/gate-eval-cache.test.ts",
      "tests/cli/gate-handler*.test.ts",
      "tests/cli/gate-pr*.test.ts",
      "tests/cli/gate-spec*.test.ts",
      "tests/cli/gate-supply-chain-units*.test.ts",
      "tests/cli/gate-tests-units*.test.ts",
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
