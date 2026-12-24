import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on what a channel's inbound message becomes (#1520, #1571, shard `channel-answers` of
 * `stryker.config.mjs`): the pause it is matched to and the answer its text is read as. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/channel-transport/*.test.ts",
      "tests/channels/bare-reply.test.ts",
      "tests/channels/missing-input-reply-units.test.ts",
      "tests/app/missing-input-reply.test.ts",
      "tests/app/list-pauses.test.ts",
    ],
  },
});
