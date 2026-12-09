import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a provider's mode, the health check's timers, the storage assembly and the tenant gate (#1356, shard `assembly-infra` of `stryker.config.mjs`). One process, no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/models/{provider-*,cost}.test.ts",
      "tests/application/*.test.ts",
      "tests/flow/limit-values.test.ts",
      "tests/flow/analyse/*.test.ts",
      // the limits a profile leaves read by the rules: the overlay's carrier, field by field
      "tests/config/workflow-limits-shelf.test.ts",
      "tests/units/timer-caps.test.ts",
      "tests/channels/{channel-rules-direct,pause-target-rules,pause-timing-rules,question-*,roles,discovery}.test.ts",
      "tests/calendar/working-calendar-rules.test.ts",
      "tests/graph/count-limit.test.ts",
      "tests/models/mutation-1356-assembly-infra-*.test.ts",
      "tests/health/{rules,health-rules-direct}.test.ts",
      "tests/storage/*.test.ts",
      "tests/app/tenant-required.test.ts",
    ],
  },
});
