import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the native Bedrock drivers (#1618, shard `models-bedrock` of `stryker.config.mjs`). One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/models/bedrock/*.test.ts"],
    // the whole application over the driver is the acceptance test: no mutant of the wire needs it
    exclude: ["tests/models/bedrock/bedrock-app.test.ts"],
  },
});
