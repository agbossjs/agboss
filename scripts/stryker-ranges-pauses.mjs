// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `pauses-stores` shard (split from `pauses`). */
export function pausesStoresShard() {
  return {
    configFile: "vitest.mutation-pauses-stores.config.ts",
    mutate: [
      "src/infrastructure/in-memory-pause-book.ts",
      "src/infrastructure/in-memory-pause-queries.ts",
      "src/infrastructure/in-memory-pause-store.ts",
      "src/infrastructure/in-memory-pause-lookup.ts",
      "src/infrastructure/in-memory-pause-polls.ts",
      "src/infrastructure/in-memory-answer-watch.ts",
      "src/infrastructure/in-memory-step.ts",
      "src/infrastructure/pause-key.ts",
      "src/infrastructure/pause-bound.ts",
    ],
  };
}

/** The `pauses-transitions` shard (split from `pauses`). */
export function pausesTransitionsShard() {
  return {
    configFile: "vitest.mutation-pauses-transitions.config.ts",
    mutate: [
      "src/infrastructure/pause-transitions.ts",
      "src/infrastructure/pause-scans.ts",
      "src/infrastructure/pause-replacement.ts",
      "src/infrastructure/pause-reassign-transition.ts",
      "src/infrastructure/pause-timeout-change.ts",
      "src/infrastructure/pause-closing.ts",
      "src/infrastructure/pause-closers.ts",
      "src/infrastructure/pause-seen.ts",
    ],
  };
}

/** The `pauses-records` shard (split from `pauses`). */
export function pausesRecordsShard() {
  return {
    configFile: "vitest.mutation-pauses-records.config.ts",
    mutate: [
      "src/infrastructure/instants.ts",
      "src/infrastructure/pause-copies.ts",
      "src/infrastructure/pause-instants-valid.ts",
      "src/infrastructure/pause-answer-instants.ts",
      "src/infrastructure/paused-run-instants.ts",
      "src/infrastructure/pause-answer-log.ts",
      "src/infrastructure/pause-log-repair.ts",
      "src/infrastructure/pause-mailboxes.ts",
      "src/infrastructure/pause-notice-plans.ts",
      "src/infrastructure/pause-limits-stored.ts",
      "src/infrastructure/pause-notices.ts",
      "src/infrastructure/pause-record.ts",
      "src/infrastructure/pause-hold-shift.ts",
      "src/infrastructure/stored-pause.ts",
    ],
  };
}

/** The `pauses-reassign` shard (split from `pauses`). */
export function pausesReassignShard() {
  return {
    configFile: "vitest.mutation-pauses-reassign.config.ts",
    mutate: [
      "src/app/pause-expiry-reassign.ts",
      "src/app/pause-expiry.ts:121-138",
      "src/app/timeout-request.ts",
      "src/app/pause-timeout.ts",
      "src/app/pause-limits.ts",
      "src/app/pause-reassign-deadline.ts",
      "src/app/pause-reassign-assignment.ts",
      "src/app/pause-reassign-names.ts",
      "src/app/pause-reassign-plan.ts",
      "src/app/pause-reassign-support.ts",
    ],
  };
}

/** The `pauses-answers` shard (split from `pauses`). */
export function pausesAnswersShard() {
  return {
    configFile: "vitest.mutation-pauses-answers.config.ts",
    mutate: [
      "src/flow/runtime/pause-asked.ts",
      "src/app/answer-assignee.ts",
      "src/app/answer-permit.ts",
      "src/app/answer-target.ts",
      "src/app/answer-parts.ts",
      "src/app/answer-verdict.ts",
      "src/app/answer-write.ts",
      "src/channels/pause-assignment.ts",
      "src/channels/verified-actor.ts",
      "src/flow/runtime/pause-answerable.ts",
      "src/flow/runtime/pause-record-made.ts:182-270",
      "src/flow/runtime/pause-open.ts",
    ],
  };
}
