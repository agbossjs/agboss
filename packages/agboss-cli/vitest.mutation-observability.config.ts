import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the generated operational artifacts (#1612, shard `observability` of `stryker-shards.mjs`):
 * the builders of the Collector config, the Prometheus rules and the Grafana dashboard, and the check that fails a
 * summed cluster gauge, a missing file and a drift. One process; the commands run in-process (`runCli`).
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
      "tests/cli/observability-generate.test.ts",
      "tests/cli/observability-check.test.ts",
      "tests/cli/observability-golden.test.ts",
      "tests/cli/observability-verify.test.ts",
      "tests/cli/observability-inputs.test.ts",
      "tests/cli/observability-assembly.test.ts",
      "tests/cli/observability-command.test.ts",
    ],
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 60_000,
    hookTimeout: 60_000,
    expect: { requireAssertions: true },
    setupFiles: [
      `${framework}testing/setup.ts`,
      new URL("../agboss/tests/setup/private-tmpdir.ts", import.meta.url).pathname,
      new URL("./tests/isolate-config.ts", import.meta.url).pathname,
    ],
  },
});
