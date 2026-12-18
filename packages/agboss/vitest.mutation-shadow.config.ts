import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the shadow replay (#1477, shard `shadow` of `stryker.config.mjs`): the cassette and its
 * tripwire, the frozen boundaries, the network block, the kept pauses, the selection, the thread's turns, both sides and
 * the verdict, and the engine end to end on the fixture desk. Loopback sockets only.
 */
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 60_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/eval/shadow/*.test.ts", "tests/a2a/client/a2a-call-record.test.ts"],
  },
});
