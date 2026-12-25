import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the hold policy (#1552, shard `hold-policy` of `stryker.config.mjs`): its defaults, the
 * proof before an automatic lift, the notices once across instances, the look and the assembly rules.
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
      "tests/application/hold-policy-defaults.test.ts",
      "tests/application/hold-auto-lift.test.ts",
      "tests/application/hold-notices.test.ts",
      "tests/application/hold-policy-look.test.ts",
      // #1843: the calls of a held tree asked about again
      "tests/application/hold-calls-asked.test.ts",
      "tests/application/hold-calls-units.test.ts",
      // #786: when the policy acts on a held tree next, which an autoscaler is woken by
      "tests/application/hold-action-plan.test.ts",
      "tests/flow/analyse/hold-policy-rules.test.ts",
      "tests/application/hold-policy-ask.test.ts",
      "tests/flow/runtime/missing-input-{pause,answer,visit,epoch,epoch-lift}.test.ts",
      // #1571 end to end: the one pause, its answer, the poll, an expired ask and the lift's new epoch
      "tests/app/missing-input-ask.test.ts",
      "tests/app/hold-policy-ask-assembly.test.ts",
      "tests/channels/pause-step-interrupts.test.ts",
    ],
  },
});
