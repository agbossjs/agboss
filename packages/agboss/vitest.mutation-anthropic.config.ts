import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the Anthropic driver (#1517, shard `anthropic` of `stryker.config.mjs`): the wire, the
 * cache planner, the stream, the usage, the guard's signals, the strip for another dialect and the models list. One
 * process, no sockets: Anthropic's API is a fake `fetch`.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/models/anthropic/*.test.ts"],
  },
});
