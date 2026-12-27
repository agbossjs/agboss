import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the cloud auth and signing foundation (#1618, shard `cloud-auth` of `stryker.config.mjs`). One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    // the binary event stream under the guard: the signals of its frames (#1618 AC5)
    include: [
      "tests/cloud/*.test.ts",
      "tests/models/streaming/aws-event-stream-guard.test.ts",
      // the places of two bindings compared as one secret (#1619)
      "tests/storage/secret-shared-spellings.test.ts",
      // #1400: the S3 driver's auth, its settings and the signed requests
      "tests/infrastructure/s3/*.test.ts",
      // #1400: the problem log and unreadable records
      "tests/infrastructure/problem-log.test.ts",
    ],
    // the whole application over the driver is the acceptance test: no mutant of the wire needs it; nor the search over
    // random interleavings (#1400), seconds long: it is about the order of requests, which no file of this shard decides
    exclude: ["tests/infrastructure/s3/s3-erasure-interleavings.test.ts"],
  },
});
