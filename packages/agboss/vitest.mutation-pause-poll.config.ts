import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the poll of a pause (#1492, shard `pause-poll` of `stryker.config.mjs`): the poll's claim, its
 * outcomes and its failures (unit and on an application), the look of the pause timers, the pacing numbers and the
 * assembly rules, the transitions the store's compare-and-sets read and the guard that keeps a build from polling what it
 * cannot continue. One process, no sockets.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{pause-poll,pause-poll-faults,pause-poll-units,poll-gate-units,poll-actor-units}.test.ts",
      "tests/channels/poll-actor.test.ts",
      "tests/application/pause-poll-look.test.ts",
      "tests/channels/channel-poll-rules.test.ts",
      "tests/infrastructure/pause-poll-{transitions,fields}.test.ts",
      "tests/channels/channel-poll-refused.test.ts",
      "tests/flow/pause-first-poll-units.test.ts",
      "tests/channels/cancel-x-pause-step-units.test.ts",
    ],
  },
});
