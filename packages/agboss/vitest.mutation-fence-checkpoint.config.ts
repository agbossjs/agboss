import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the leased and the ordered checkpoint savers and the observed pass (#1366, shard `fence-checkpoint` of `stryker.config.mjs`).
 * One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/fence-checkpoint-units.test.ts",
      "tests/app/fence-observed-pass-units.test.ts",
      "tests/app/{ordered-checkpoint-saver,ordered-code-point,ordered-latest-edges,lease-scope-checkpoint}.test.ts",
      // #1401, #1458: the sealed checkpoint, and the hold of a tree whose checkpoint no key opens or whose input is missing
      "tests/app/{sealed-checkpointer,sealed-checkpointer-units,checkpoint-readable,framework-hold}.test.ts",
      "tests/pii/held-checkpoint.test.ts",
      // #1763: an outbound call no key opens, whoever catches its error
      "tests/app/{step-hold-units,unsealed-call-hold}.test.ts",
      "tests/graph/agent-loop/approval-sealed.test.ts",
      "tests/flow/runtime/{required-input-hold,restored-values,restored-values-shapes,hold-errors}.test.ts",
      "tests/app/{lift-hold,hold-commands,hold-of-calls,unknown-call-hold,unknown-call-kept-units}.test.ts",
      // #1571: an operator's lift marks the pauses that had closed unanswered
      "tests/flow/runtime/missing-input-epoch-lift.test.ts",
      "tests/pii/held-input.test.ts",
      "tests/app/{restored-check,framework-hold-units}.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      // #1852: late-write flush retries and error classification (src/run/late-write-errors.ts)
      "tests/app/{pass-wait,late-write-failures}.test.ts",
      "tests/app/{lease-retake.units,lease-units,lease-yields-units}.test.ts",
      "tests/app/{late-pause-above-fence,late-pause-keeps-lease,late-pause-same-saver-chain}.test.ts",
      "tests/langchain-adapter/late-writes.test.ts",
      // #1843: calls of unknown outcome asked again and cancelled
      "tests/app/{recorded-calls-units,unknown-call-asked}.test.ts",
      // direct unit tests covering fence-checkpoint shard survivors (#1852, #1843)
      "tests/app/fence-checkpoint-run-units.test.ts",
      "tests/app/fence-checkpoint-lease-units.test.ts",
      "tests/app/fence-checkpoint-hold-units.test.ts",
    ],
  },
});
