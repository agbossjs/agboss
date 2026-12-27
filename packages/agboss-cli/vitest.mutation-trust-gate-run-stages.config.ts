import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on `gate run`, its stages and stops, the eval stage, problems, verdicts, and summary (#1464,
 * #1629, shard `trust-gate-run-stages` of `stryker-shards.mjs`).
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
      "tests/cli/{gate,gate-build,gate-tests,gate-supply-chain}.test.ts",
      "tests/cli/gate-eval-blind.test.ts",
      "tests/cli/gate-eval-kill.test.ts",
      "tests/cli/gate-eval-plan.test.ts",
      "tests/cli/gate-eval-run-kill.test.ts",
      "tests/cli/gate-eval-stage-kill.test.ts",
      "tests/cli/gate-eval-stage.test.ts",
      "tests/cli/gate-eval.test.ts",
      "tests/cli/gate-problems-plumbing.test.ts",
      "tests/cli/gate-run-units*.test.ts",
      "tests/cli/gate-stop*.test.ts",
      "tests/cli/gate-summary.test.ts",
      "tests/cli/gate-verdicts.test.ts",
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
