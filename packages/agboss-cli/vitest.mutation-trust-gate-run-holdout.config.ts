import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the holdout in custody, drift, judge gate CLI, certify CLI, and `run-all` settlement
 * (#1468, #866, #1664, shard `trust-gate-run-holdout` of `stryker-shards.mjs`).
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
      "tests/cli/gate-eval-drift.test.ts",
      "tests/cli/gate-eval-judge-cache.test.ts",
      "tests/cli/gate-eval.test.ts",
      "tests/cli/holdout*.test.ts",
      "tests/eval/certify-cli-units.test.ts",
      "tests/eval/drift-cli.test.ts",
      "tests/eval/holdout*.test.ts",
      "tests/eval/judge-gate-cli*.test.ts",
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
