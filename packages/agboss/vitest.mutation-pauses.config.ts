import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the built-in in-memory pause store (#1356, shard `pauses` of `stryker.config.mjs`): the pause store contract on the in-memory stores (the other contracts of the conformance run take most of it and kill none of these mutants), the pause records, their orphans and wakes, the extension, reassignment, reminders and deadlines. One process, no
 * nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/store-conformance.in-memory.test.ts",
      "tests/infrastructure/pause-key-of-columns.test.ts",
      "tests/infrastructure/{instants,pause-poll-transitions,pause-rules-units,pause-limits-stored,pause-mailboxes-units,pause-transitions-units,pause-reassign-transition-units,pause-store-units,pause-copies-units,pause-instants-refusal,pause-mailbox-store-units,recovery-log-repair,orphan-pauses,orphan-wakes,pause-record-kind,stored-pause-reading,recovery-wake-order}.test.ts",
      "tests/app/pause-{closed-error,decide-stale,expiry-*,extension,limits-stored,set-timeout,reassign-moved-extension,reassign-names-units,reassign-targets,reassignment*,reminders,working-time}.test.ts",
      "tests/app/{tree-end-pauses,tree-end-pauses-units,list-pauses,pause-answer-log,pause-dates-public}.test.ts",
      "tests/metrics/pause-metrics.test.ts",
      // #1520: whose answer asks permitAnswer (answer-permit.ts's isPersonsAnswer)
      "tests/app/poll-actor-units.test.ts",
      // #1458: a hold's lift shifts the open pauses' deadlines once per epoch
      "tests/app/lift-hold.test.ts",
      // #1571: which pause closed unanswered, and the key a lift marks it under
      "tests/flow/runtime/missing-input-{epoch,epoch-lift}.test.ts",
      // #1307, Q-D: where the limits are first written
      "tests/sweep-1366h/flow/pause-record-made-1366h.test.ts",
      "tests/flow/pause-record-deadlines.test.ts",
      "tests/flow/pause-open-units.test.ts",
      "tests/app/answer-permit-units.test.ts",
      // #1520: who may answer a pause that names assignees
      "tests/channel-transport/assignee-answers.test.ts",
      // #1492: the answer is recorded by the permit-guarded resolve or, for a poll, under the claim's token
      "tests/app/answer-write-units.test.ts",
      // #1492: the first poll a pause marked sent after a lost step write is scheduled
      "tests/flow/pause-asked-units.test.ts",
      "tests/app/pause-timeout-request-units.test.ts",
      "tests/app/pause-reassign-plan-units.test.ts",
      "tests/app/pause-expiry-reassign-units.test.ts",
      "tests/app/pause-reassign-deadline-units.test.ts",
      "tests/app/pause-timeout-units.test.ts",
      "tests/app/cancel-x-pause-expiry-units.test.ts",
      "tests/infrastructure/pause-instants-labels-units.test.ts",
      "tests/infrastructure/pause-records-shapes-units.test.ts",
      // #1471: the in-memory pause store anonymises an actor
      "tests/infrastructure/pause-store-actors-units.test.ts",
      // #1471 D25: a pause of an erased tree is refused
      "tests/infrastructure/sqlite/pause-erased-write.test.ts",
      "tests/channels/pause-step{,-deadline,-working-time}.test.ts",
      // #1356: the answer permit
      "tests/channels/pause-permit-unresolved.test.ts",
    ],
  },
});
