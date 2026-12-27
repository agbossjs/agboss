import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on `agboss executions watch` and the live inspector (#1613, shard `executions-watch` of
 * `stryker-shards.mjs`): the stream of an execution read from the application's own SQLite stream store, printed as a
 * timeline or as one JSON event per line, and a token-gated server of it on 127.0.0.1. One process.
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
      "tests/cli/executions-watch.test.ts",
      "tests/cli/executions-watch-units.test.ts",
      "tests/cli/printable.test.ts",
      "tests/hub/live-inspector.test.ts",
      "tests/hub/live-inspector-edges.test.ts",
      "tests/hub/inspector-start.test.ts",
      "tests/operator/remote-records.test.ts",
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
