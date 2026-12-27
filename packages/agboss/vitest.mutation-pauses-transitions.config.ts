import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `pauses-transitions` (split from `pauses`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/answer-log-failure.test.ts",
      "tests/app/answer-permit-units.test.ts",
      "tests/app/answer-write-units.test.ts",
      "tests/app/cancel-x-pause-expiry-units.test.ts",
      "tests/app/lift-hold.test.ts",
      "tests/app/pause-reassign-deadline-units.test.ts",
      "tests/app/pause-reassign-plan-units.test.ts",
      "tests/app/pause-timeout-request-units.test.ts",
      "tests/app/pause-timeout-units.test.ts",
      "tests/app/pause-{closed-error,decide-stale,expiry-*,extension,limits-stored,set-timeout,reassign-moved-extension,reassign-names-units,reassign-targets,reassignment*,reminders,working-time}.test.ts",
      "tests/app/poll-actor-units.test.ts",
      "tests/app/{pause-reminders.sqlite,pause-expiry-instances.sqlite,pause-notice-crash.sqlite,cancel-paused-crash.sqlite}.test.ts",
      "tests/app/{tree-end-pauses,tree-end-pauses-units,list-pauses,pause-answer-log,pause-dates-public}.test.ts",
      "tests/channel-transport/*.test.ts",
      "tests/channels/pause-assignment.test.ts",
      "tests/channels/pause-permit-unresolved.test.ts",
      "tests/channels/pause-step{,-deadline,-working-time}.test.ts",
      "tests/flow/pause-asked-units.test.ts",
      "tests/flow/pause-open-units.test.ts",
      "tests/flow/pause-record-deadlines.test.ts",
      "tests/flow/runtime/missing-input-{epoch,epoch-lift}.test.ts",
      "tests/infrastructure/pause-answer-move.test.ts",
      "tests/infrastructure/pause-instants-labels-units.test.ts",
      "tests/infrastructure/pause-key-of-columns.test.ts",
      "tests/infrastructure/pause-records-shapes-units.test.ts",
      "tests/infrastructure/pause-store-actors-units.test.ts",
      "tests/infrastructure/sqlite/stored-wrong-json-sites.test.ts",
      "tests/infrastructure/sqlite/{pause-*,pauses-v2-migration,sqlite-pause-*,paused-run-unreadable}.test.ts",
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
      "tests/infrastructure/{instants,pause-poll-transitions,pause-rules-units,pause-limits-stored,pause-mailboxes-units,pause-transitions-units,pause-reassign-transition-units,pause-store-units,pause-copies-units,pause-instants-refusal,pause-mailbox-store-units,recovery-log-repair,orphan-pauses,orphan-wakes,pause-record-kind,stored-pause-reading,recovery-wake-order}.test.ts",
      "tests/infrastructure/{pause-store-units,pause-mailbox-store-units}.test.ts",
      "tests/metrics/pause-metrics.test.ts",
      "tests/sweep-1366h/flow/pause-record-made-1366h.test.ts",
    ],
  },
});
