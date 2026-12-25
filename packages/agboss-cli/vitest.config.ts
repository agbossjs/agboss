import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, the same modules its test fixtures import. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/** One shard of CI's run (`npm run coverage:shard`): the thresholds are the merge's (`coverage:merge`). */
const SHARD_RUN = process.env.AGBOSS_COVERAGE_SHARD === "1";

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
    include: ["tests/**/*.test.ts"],
    // most CLI tests spawn the built `agboss` (several runs per test): CI runners are slower than 5 s
    testTimeout: 30_000,
    // the first call of a file loads the whole CLI, and a `beforeAll` may make it: the same time as a test
    hookTimeout: 30_000,
    // a test that asserts nothing proves nothing (#180)
    expect: { requireAssertions: true },
    exclude: ["node_modules/**"],
    // the workflow matchers, from the same source as the fixtures (a setup file skips the aliases)
    setupFiles: [
      `${framework}testing/setup.ts`,
      new URL("../agboss/tests/setup/private-tmpdir.ts", import.meta.url).pathname,
      // #1587: names a test that holds the event loop near vitest's fixed 60 s worker RPC deadline
      new URL("../agboss/tests/setup/loop-stall-report.ts", import.meta.url).pathname,
      // #1625: a testWith that would replace listed stores without a word is refused
      new URL("../agboss/tests/setup/named-storage.ts", import.meta.url).pathname,
      new URL("./tests/isolate-config.ts", import.meta.url).pathname,
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // thin entry points and interactive prompts, exercised by hand and by the e2e tests' `agboss` runs
      exclude: [
        "src/cli.ts",
        "src/cli/main.ts",
        "src/cli/create.ts",
        "src/cli/generate.ts",
        "src/scaffold/questions.ts",
        "src/describe.ts",
        "src/check.ts",
        "src/rag-index.ts",
        "src/chat.ts",
        // they wait for a server or a watcher until Ctrl+C: dev's runs by its e2e test's `agboss dev`
        "src/dev.ts",
        "src/studio.ts",
        // the LangGraph server's child process: run by the e2e test's `agboss studio` (#791)
        "src/cli/studio-server.ts",
        "src/cli/stop-signal.ts",
        // agboss eval ui serves until Ctrl+C: its server and routes are tested on their own
        "src/eval/ui-cli.ts",
        // agboss hub ui serves until Ctrl+C too: its routes and the shared server are tested on their own
        "src/hub/ui/hub-ui-cli.ts",
        "src/cli/ask.ts",
        "src/eval/cli.ts",
        "src/eval/cli-deps.ts",
        "src/eval/compare-cli.ts",
      ],
      reporter: SHARD_RUN ? [] : ["text", "html", "json-summary"],
      thresholds: SHARD_RUN
        ? undefined
        : { lines: 80, branches: 80, functions: 80, statements: 80 },
    },
  },
});
