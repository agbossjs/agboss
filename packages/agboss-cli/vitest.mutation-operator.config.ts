import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the operator commands (#1624, shard `operator` of `stryker-shards.mjs`): `agboss pauses`,
 * `agboss threads`, `agboss reflect` and `agboss db` in-process (`runCli`) on the headless fixture's stores, and the duration flag's grammar. One process.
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
      "tests/cli/pauses-cli.test.ts",
      "tests/cli/threads-cli.test.ts",
      "tests/cli/reflect-cli.test.ts",
      "tests/cli/time-options.test.ts",
      "tests/cli/duration-option.test.ts",
      "tests/cli/db-assigned-pauses.test.ts",
      "tests/cli/db-cli.test.ts",
      "tests/cli/db-handlers.test.ts",
      "tests/cli/redact.test.ts",
      "tests/cli/operator-refusals.test.ts",
      "tests/cli/operator-options.test.ts",
      "tests/cli/operator-handlers.test.ts",
      "tests/cli/pauses-verbs.test.ts",
      "tests/operator/control-app.test.ts",
      "tests/operator/operator-core-units.test.ts",
      "tests/operator/reflect-units.test.ts",
      "tests/operator/remote-answer-units.test.ts",
      "tests/operator/remote-cli.test.ts",
      "tests/operator/remote-client-units.test.ts",
      "tests/operator/remote-commands.test.ts",
      "tests/operator/remote-control-units.test.ts",
      "tests/operator/remote-degraded.test.ts",
      "tests/operator/remote-experiments.test.ts",
      "tests/operator/remote-lines.test.ts",
      "tests/operator/remote-option-reach.test.ts",
      "tests/operator/remote-options-units.test.ts",
      "tests/operator/remote-outcome.test.ts",
      "tests/operator/remote-pause-caller.test.ts",
      "tests/operator/remote-records-units.test.ts",
      "tests/operator/remote-records.test.ts",
      "tests/operator/remote-safe-output.test.ts",
      "tests/operator/remote-schedules.test.ts",
      "tests/operator/remote-surface-units.test.ts",
      "tests/operator/remote-url-secrets.test.ts",
      "tests/operator/token-source.test.ts",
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
