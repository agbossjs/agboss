import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the cancel shard (#1356) — a copy of the takeover config with the pause and stop units — (shard `cancel` of
 * `stryker.config.mjs`): the leases' yields, attempts, takes and moves, finished work, an end heard
 * once, the recovery sweep and an undo a takeover finishes. One process, no nested vitest and no
 * pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{lease-*,held-lease*,tree-moves-units,recover-root-units,tree-ends-units,ended-tree-units,finished-*,*end-once*,remote-child-yield,execution-fence*,compensation-recovery*,kept-undo-takeover,hand-over-records,cancel*,resume-across-deployments,child-failure-once,close-waits-for-steps,pause-withdrawals,zombie-evidence,undo-fence}.test.ts",
      "tests/infrastructure/{lease-*,execution-lease-*-bites,recovery*,concurrent-resume}.test.ts",
      "tests/budgets/{exemption-takeover,spend-once-takeover}.test.ts",
      // #1529: app.steer through the interrupt controls, its lease marks, and the directive a tree's end clears
      "tests/app/steer.test.ts",
      // #860: a run no recovery continues, and its lost pass's call of unknown cost (D1)
      "tests/app/{without-recovery,lost-attempt}.test.ts",
      // #1872: what the steps that have not finished spent, in every report of the tree
      "tests/finops/resting-spend.test.ts",
      // #1307: a Date fact of an error is an ISO text in its details
      "tests/core/error-details-dates.test.ts",
      // #1090: a new run handed over before its first checkpoint, and after it
      "tests/app/{first-checkpoint-hand-over,writes-window-takeover}.test.ts",
      // #1098: a tree lost in the writes window at an answer — a waiting resume, an own-thread child
      "tests/app/writes-window-{resume,pauses}.test.ts",
      // #1187: the drain's mark before it takes an answer, the wake of a paused root beside one
      "tests/app/{drain-rest-mark,answered-wake-units}.test.ts",
      // #1694: the end a fenced holder defers to its rest
      "tests/app/deferred-end-units.test.ts",
      // #1700: a failure before an Immediate pause, ended at rest once, its record kept once
      "tests/app/pause-failed-step.test.ts",
      // #1857: a step calls the application about its own tree
      "tests/app/own-tree-call.test.ts",
      "tests/app/another-tree-call.test.ts",
      "tests/core/step-local.test.ts",
      "tests/app/run-once-call.test.ts",
      "tests/application/app-door.test.ts",
      // #1356: the wake of a parked root an `app.unpause` died on
      "tests/app/parked-wake-units.test.ts",
      // #1090: a new run handed over before its first checkpoint write is told it did not start
      "tests/app/unstarted-run-units.test.ts",
      // #1356: how a drained tree stands in its kept record
      "tests/app/tree-drain-units.test.ts",
      // #1179: the pass of a tree left mid-pass, its waiting check pinned on its own
      "tests/app/stalled-pass-units.test.ts",
      "tests/infrastructure/{orphan-pauses,orphan-wakes,recovery-wake-order}.test.ts",
      // #1325a: the hand-over kinds and records, the families' classes and how a class is caught
      "tests/errors/{family-routing,error-families,error-record-families,cancel-fenced,family-machinery-units,hand-over-records}.test.ts",
      // #1356: the stop marks and the lease that stops, where they are tested
      "tests/infrastructure/finish-over-mark.test.ts",
      "tests/infrastructure/pause-fence-units.test.ts",
      "tests/app/child-pause-watch-units.test.ts",
      // an operator's pause, its lift and a stop (#1341), end to end through the public calls
      "tests/app/pause.test.ts",
      "tests/app/unpause-after-answered-park.test.ts",
      "tests/app/stop-across-instances.test.ts",
      // #1356: the pause and stop commands' units, the stop and pause marks' reads
      // #1624: an operator interrupts a user-owned thread as a named actor
      "tests/app/thread-actor-override.test.ts",
      // an operator's unpause with anyOwner moves the tree as its owner
      "tests/app/unpause-any-owner.test.ts",
      "tests/app/operator-caller-units.test.ts",
      // #1609: a read that fails right after a take, and a late resume of a tree frozen and then ended
      "tests/app/{take-read-failure,resume-after-frozen-end}.test.ts",
      // #1614: cancel and stop of queued roots, and what an Ingress instance may do to a tree it never holds
      "tests/app/{ingress-controls,execution-roles,enqueue-cancel-and-crash,enqueue-cancel-corners,enqueue-cancel-bound}.test.ts",
      "tests/app/{external-pause*,parked-units,stop*,pause-parked-orphan,pause-cancel-fence,unpause*,interrupt-*,list-pauses,pause-answer-guarded}.test.ts",
    ],
  },
});
