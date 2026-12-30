import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `cancel-stops` (split from `cancel-leases`, #1609). One process, no sockets.
 * Listed are the tests that kill a mutant of any `cancel-*` shard, the same in each: with every test of the area the first run,
 * in one worker, came near Stryker's limit of 10 min (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/{another-tree-call,cancel-across-instances,cancel-before-record}.test.ts",
      "tests/app/{cancel-bound-units,cancel-claimed-roots,cancel-fence,cancel-other-workflow}.test.ts",
      "tests/app/{cancel-parked-race,cancel-parked-sweep,cancel-paused-crash.sqlite}.test.ts",
      "tests/app/{cancel-queued-child-wait,cancel-remote-units,cancel-requests-units}.test.ts",
      "tests/app/{cancel-resting-sweep.sqlite,cancel-thread-scope,cancel-tree-units}.test.ts",
      "tests/app/{cancel-watch-units,cancel-without-row,deferred-end-units,end-once-matrix.durable}.test.ts",
      "tests/app/{enqueue-cancel-bound,enqueue-cancel-corners,execution-fence-scopes}.test.ts",
      "tests/app/{external-pause-units,first-checkpoint-hand-over,held-lease-abandon}.test.ts",
      "tests/app/{ingress-controls,interrupt-controls-units,interrupt-requests-units}.test.ts",
      "tests/app/{interrupt-thread-units,interrupt-wait,lease-lost-units,lease-marks-steering}.test.ts",
      "tests/app/{lease-marks-units,lease-releases-units,lease-reporting-units,lease-stopped-units}.test.ts",
      "tests/app/{list-pauses,operator-caller-units,own-execution-units,own-tree-call,parked-units}.test.ts",
      "tests/app/{pause-failed-step,pause-unpause-thread-units,pause,run-once-call,steer}.test.ts",
      "tests/app/{stop-across-instances,stop-between-passes-recovery,stop-between-passes-strict}.test.ts",
      "tests/app/{stop-between-passes,stop-damaged-checkpoint}.test.ts",
      "tests/app/{stop-handover-budget-and-remote-pause,stop-keeps-finished,stop-remote-child,stop}.test.ts",
      "tests/app/{take-end-units,take-read-failure,thread-actor-override,tree-moves-units}.test.ts",
      "tests/app/{undo-fence,unpause-any-owner,unpause-cut-short,unpause-move-units,unpause-tree}.test.ts",
      "tests/app/{writes-window-takeover,zombie-evidence}.test.ts",
      "tests/application/app-door.test.ts",
      "tests/core/step-local.test.ts",
      "tests/infrastructure/{cancel-stores-units,ended-tree-contract,pause-fence-units}.test.ts",
    ],
  },
});
