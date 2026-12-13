import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the Gemini drivers (#1518, shard `gemini` of `stryker.config.mjs`): the wire, the
 * service-account token, the usage in the ledger's terms, and how the guard of a streamed answer reads Gemini's
 * events and the OpenAI ones. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/models/gemini/*.test.ts",
      // the OpenAI events the guard reads beside Gemini's
      "tests/models/streaming/event-stream.test.ts",
      // #1517: the Anthropic events the guard reads beside them (the signals live in the same module)
      "tests/models/anthropic/anthropic-{details,stream}.test.ts",
    ],
    // the whole application over the driver is the acceptance test: no mutant of the wire needs it
    exclude: ["tests/models/gemini/gemini-app.test.ts"],
  },
});
