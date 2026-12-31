import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the assembly's rules on a limit or a price (#1366, shard `assembly-rules` of `stryker.config.mjs`): the application's limits, its channels' and questions' deadlines and working time, the count limits and a tool's expiry; its other parts are the shards `assembly-flow`, `assembly-infra` and `assembly-options` (#1356). One process, no pods.
 * Many mutants are static, and each of those runs every test file here: only the files that kill a mutant of the shard are
 * listed. With all the assembly's tests (about 200 files) a cold run took more than the 4 h of its CI job (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/application/{application-rules-direct,contexts,execution-history,history-ttl-earlier-rows,history-ttl,limit-fields,limit-rules-direct,mutation-1356-assembly-rules-listed,mutation-1356-assembly-rules-providers,pause-listener,rules,soft-limits}.test.ts",
      "tests/calendar/working-calendar-rules.test.ts",
      "tests/channels/{channel-rules-direct,discovery,mutation-1356-assembly-rules-channels,pause-target-rules,question-rules,question-tool-races,question-tool-rules,roles}.test.ts",
      "tests/components/mutation-1356-assembly-rules-tool-timeout.test.ts",
      "tests/flow/analyse/{mutation-1356-assembly-rules-options,options-rules-direct,options,run-ttl-rules}.test.ts",
      "tests/units/timer-caps.test.ts",
    ],
  },
});
