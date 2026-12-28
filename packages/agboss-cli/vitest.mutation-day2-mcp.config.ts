import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the CLI's MCP server (#1625, shard `day2-mcp` of `stryker-shards.mjs`):
 * the MCP server in process, confinement, schemas, environment isolation, and call handling.
 * No test here spawns a runner or builds a project: one process.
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
