import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the eval gates of #726 (shard `eval-gates` of `stryker-shards.mjs`): the model-switch verdicts, the period spend ledger and its stores, the notifications.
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
      "tests/cli/model-switch-gate.test.ts",
      "tests/cli/period-spend-ledger.test.ts",
      "tests/cli/gate-notify.test.ts",
      "tests/cli/eval-gates-units.test.ts",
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
