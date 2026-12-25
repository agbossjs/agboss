import { defineConfig } from "vitest/config";
import { EvenShards } from "./tests/setup/even-shards.js";

/** The fault suite's files (#484): each runs pods, so they run one at a time. */
const FAULT_FILES = ["tests/faults/**/*.test.ts"];
/**
 * #1020: CI runs the suite in shards and merges their reports in one place (`vitest --merge-reports
 * --coverage`). A shard sees a slice of the tests, so its own coverage proves nothing: the shard
 * writes its coverage into the blob and leaves the thresholds to the merge.
 */
const SHARD_RUN = process.env.AGBOSS_COVERAGE_SHARD === "1";
const EXCLUDED = ["tests/smoke/**", "node_modules/**", "tests/fixtures/contracts/**"];

export default defineConfig({
  test: {
    // a test that asserts nothing proves nothing (#180)
    expect: { requireAssertions: true },
    // the contract fixtures run only inside tests/testing/contracts (#481: a nested vitest)
    exclude: EXCLUDED,
    // a shard gets its share of the long files, and starts with them
    sequence: { sequencer: EvenShards },
    // the workflow matchers (agboss/testing/setup in a project)
    setupFiles: [
      "./src/testing/setup.ts",
      "./tests/setup/no-timer-overflow.ts",
      "./tests/setup/private-tmpdir.ts",
      // #1587: names a test that holds the event loop near vitest's fixed 60 s worker RPC deadline
      "./tests/setup/loop-stall-report.ts",
      // #1625: a testWith that would replace listed stores without a word is refused
      "./tests/setup/named-storage.ts",
    ],
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: [...FAULT_FILES, ...EXCLUDED],
          // 5 s only caught a slow machine: under load (3 workers beside other gates) ordinary cases ran
          // 5-11 s and failed, while 20 s still catches a hang. A test that asserts a timing keeps its own
          // tighter bound. Hooks match (#1225).
          testTimeout: 20_000,
          hookTimeout: 20_000,
        },
      },
      // #484: the fault suite's files spawn real pods — one file at a time, beside the rest
      {
        extends: true,
        test: {
          name: "faults",
          include: FAULT_FILES,
          pool: "forks",
          poolOptions: { forks: { singleFork: true } },
        },
      },
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // thin entry points, exercised by `npm run studio`
      exclude: ["src/studio.ts", "src/graph/studio-graph.ts"],
      reporter: SHARD_RUN ? [] : ["text", "html", "json-summary"],
      thresholds: SHARD_RUN
        ? undefined
        : {
            lines: 80,
            branches: 80,
            functions: 80,
            statements: 80,
            // DTOs (#118): the data every tool and server exchanges
            "src/dto/**": { lines: 90, branches: 90, functions: 90, statements: 90 },
            // the model-call seam (#135): every model call goes through it
            "src/llm/gateway.ts": { lines: 90, branches: 90, functions: 90, statements: 90 },
            // model providers (#151): every model call's provider, retries, breaker, wire form
            "src/models/**": { lines: 90, branches: 90, functions: 90, statements: 90 },
            // the app and the testing toolkit (#135)
            "src/app/**": { lines: 90, branches: 90, functions: 90, statements: 90 },
            "src/testing/**": { lines: 90, branches: 90, functions: 90, statements: 90 },
            // the agent's own loop (#150)
            "src/graph/agent-loop/**": { lines: 90, branches: 90, functions: 90, statements: 90 },
          },
    },
  },
});
