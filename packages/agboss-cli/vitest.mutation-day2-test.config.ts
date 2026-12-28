import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on `agboss test` and component target matching (#1625, shard `day2-test` of
 * `stryker-shards.mjs`): the report and target names, proofs and sealing, plus `mcp-cli-calls.test.ts`
 * (which covers the graceful SIGTERM path of `src/test/run-child.ts`).
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@agboss\/core$/, replacement: `${framework}index.ts` },
      { find: /^@agboss\/core\/testing\/setup$/, replacement: `${framework}testing/setup.ts` },
      { find: /^@agboss\/core\/internal$/, replacement: `${framework}internal.ts` },
      { find: /^@agboss\/core\/([\w-]+)$/, replacement: `${framework}$1/index.ts` },
    ],
  },
  test: {
    include: [
      "tests/test/test-units.test.ts",
      "tests/test/targets-parts.test.ts",
      "tests/test/summaries.test.ts",
      "tests/test/prove.test.ts",
      "tests/test/direct-proofs.test.ts",
      "tests/test/run-child.test.ts",
      "tests/test/run-child-units.test.ts",
      "tests/test/seal.test.ts",
      "tests/test/test-day2-units.test.ts",
      "tests/test/proof-day2-units.test.ts",
      "tests/mcp-cli/mcp-cli-calls.test.ts",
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
