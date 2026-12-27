import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the Day-2 commands (#1625, shard `day2` of `stryker-shards.mjs`): the MCP server in process,
 * the refactor's pure parts and its all-or-nothing write, `agboss test`'s report and target names, and the provenance of
 * a generated OpenAPI client. No test here spawns a runner or builds a project: one process.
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
      "tests/mcp-cli/mcp-cli.test.ts",
      "tests/mcp-cli/mcp-cli-security.test.ts",
      "tests/mcp-cli/mcp-cli-units.test.ts",
      "tests/mcp-cli/mcp-cli-command.test.ts",
      "tests/mcp-cli/mcp-cli-calls.test.ts",
      "tests/mcp-cli/mcp-cli-remote.test.ts",
      "tests/mcp-cli/mcp-cli-variables.test.ts",
      "tests/mcp-cli/mcp-cli-day2-units.test.ts",
      "tests/mcp-cli/mcp-cli-handle.test.ts",
      "tests/refactor/units.test.ts",
      "tests/refactor/day2-units.test.ts",
      "tests/refactor/transaction.test.ts",
      "tests/refactor/confirm.test.ts",
      "tests/refactor/refactor-parts.test.ts",
      "tests/refactor/review-fixes.test.ts",
      "tests/refactor/second-look.test.ts",
      "tests/test/test-units.test.ts",
      "tests/test/targets-parts.test.ts",
      "tests/test/summaries.test.ts",
      "tests/test/prove.test.ts",
      "tests/test/direct-proofs.test.ts",
      "tests/test/run-child.test.ts",
      "tests/test/seal.test.ts",
      "tests/test/test-day2-units.test.ts",
      "tests/test/proof-day2-units.test.ts",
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
