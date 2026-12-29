import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on refactor, workflow scope, and OpenAPI sync (#1625, shard `day2-refactor` of
 * `stryker-shards.mjs`): the refactor's pure parts and its all-or-nothing write, and the provenance and sync
 * plan of a generated OpenAPI client. No test here spawns a runner or builds a project: one process.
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
      "tests/refactor/units.test.ts",
      "tests/refactor/day2-units.test.ts",
      "tests/refactor/transaction.test.ts",
      "tests/refactor/confirm.test.ts",
      "tests/refactor/refactor-parts.test.ts",
      "tests/refactor/review-fixes.test.ts",
      "tests/refactor/second-look.test.ts",
      "tests/refactor/remove.test.ts",
      "tests/refactor/rename.test.ts",
      "tests/refactor/rename-scripts.test.ts",
      "tests/scaffold/openapi-provenance.test.ts",
      "tests/scaffold/openapi-injection.test.ts",
      "tests/scaffold/openapi-removed.test.ts",
      "tests/scaffold/openapi-sync-parts.test.ts",
      "tests/scaffold/openapi-sync-plan.test.ts",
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
