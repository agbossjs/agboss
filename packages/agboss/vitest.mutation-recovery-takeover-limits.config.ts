import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `recovery-takeover-limits` (split from `recovery-takeover`, #1609). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/child-pause-watch-units.test.ts",
      "tests/app/loop-watch-units.test.ts",
      "tests/app/parked-wake-units.test.ts",
      "tests/app/pause-failed-step.test.ts",
      "tests/app/pause.test.ts",
      "tests/app/recovery-admission-units.test.ts",
      "tests/app/recovery-pass-trace-units.test.ts",
      "tests/app/recovery-take-units.test.ts",
      "tests/app/stalled-pass-units.test.ts",
      "tests/app/steer.test.ts",
      "tests/app/stop-across-instances.test.ts",
      "tests/app/takeover-span-link.test.ts",
      "tests/app/takeover-{limit,outage,owed-units,payload,position,reading,reading-units,refused,slow-effect,streak,unbegun,undo}.test.ts",
      "tests/app/tree-drain-units.test.ts",
      "tests/app/tree-resume-take-units.test.ts",
      "tests/app/unpause-after-answered-park.test.ts",
      "tests/app/unstarted-run-units.test.ts",
      "tests/app/writes-window-{resume,pauses}.test.ts",
      "tests/app/{drain-rest-mark,answered-wake-units,left-answers}.test.ts",
      "tests/app/{fenced-work-time,store-outages}.test.ts",
      "tests/app/{first-checkpoint-hand-over,writes-window-takeover}.test.ts",
      "tests/app/{lease-*,held-lease*,tree-moves-units,recover-root-units,tree-ends-units,ended-tree-units,finished-*,*end-once*,remote-child-yield,execution-fence*,compensation-recovery*,kept-undo-takeover,hand-over-records,cancel*,resume-across-deployments,child-failure-once,close-waits-for-steps,pause-withdrawals,zombie-evidence,undo-fence}.test.ts",
      "tests/app/{without-recovery,lost-attempt}.test.ts",
      "tests/application/answered-watch-units.test.ts",
      "tests/budgets/{exemption-takeover,spend-once-takeover}.test.ts",
      "tests/core/error-details-dates.test.ts",
      "tests/errors/{family-routing,error-families,error-record-families,cancel-fenced,family-machinery-units,hand-over-records}.test.ts",
      "tests/finops/resting-spend.test.ts",
      "tests/infrastructure/answered-watch-sweep.test.ts",
      "tests/infrastructure/finish-over-mark.test.ts",
      "tests/infrastructure/pause-fence-units.test.ts",
      "tests/infrastructure/root-wakes-units.test.ts",
      "tests/infrastructure/{lease-*,execution-lease-*-bites,recovery*,concurrent-resume}.test.ts",
      "tests/infrastructure/{orphan-pauses,orphan-wakes,recovery-wake-order}.test.ts",
      "tests/tracing/takeover-audit.test.ts",
    ],
  },
});
