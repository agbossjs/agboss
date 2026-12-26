// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `recovery-takeover` shard (split from `recovery`). */
export function recoveryTakeoverShard() {
  return {
    configFile: "vitest.mutation-recovery-takeover.config.ts",
    mutate: [
      "src/app/takeover-hold.ts",
      "src/app/takeover-limit.ts",
      "src/app/takeover-owed.ts",
      "src/app/takeover-position.ts",
      "src/app/takeover-reading.ts",
      "src/app/takeover-streak.ts",
      "src/app/takeover-text.ts",
      "src/app/undo-takeover.ts",
      "src/app/unbegun-takeover.ts",
      "src/app/remote/child-takeover.ts",
    ],
  };
}

/** The `recovery-wakes` shard (split from `recovery`). */
export function recoveryWakesShard() {
  return {
    configFile: "vitest.mutation-recovery-wakes.config.ts",
    mutate: [
      "src/app/answered-wake.ts",
      "src/app/left-answers.ts",
      "src/infrastructure/root-wakes.ts",
      "src/infrastructure/wake-queue.ts",
      "src/infrastructure/recoveries-at-work.ts",
      "src/application/answered-watch.ts",
      "src/app/store-outages.ts",
      "src/app/loop-watch.ts",
      "src/infrastructure/fenced-work-time.ts",
      "src/app/timed-effect-work.ts",
    ],
  };
}

/** The `recovery-pass` shard (split from `recovery`). */
export function recoveryPassShard() {
  return {
    configFile: "vitest.mutation-recovery-pass.config.ts",
    mutate: [
      "src/app/recover-root.ts",
      "src/app/recovery-pass.ts",
      "src/app/recovery-take.ts",
      "src/app/unread-tree.ts",
      "src/app/holder-word.ts",
      "src/app/take-report.ts",
      "src/app/recent-ids.ts",
      "src/app/lost-attempt.ts",
      "src/app/unstarted-run.ts",
      "src/app/cancel-request-anew.ts",
    ],
  };
}

/** The `recovery-ends` shard (split from `recovery`). */
export function recoveryEndsShard() {
  return {
    configFile: "vitest.mutation-recovery-ends.config.ts",
    mutate: [
      "src/app/ended-outcome.ts",
      "src/app/ended-tree.ts",
      "src/app/ended-tree-readable.ts",
      "src/app/ended-tree-record.ts",
      "src/app/tree-ends.ts",
      "src/app/tree-moves.ts",
      "src/app/tree-resume-take.ts",
      "src/app/tree-drain.ts",
      "src/app/root-admission.ts",
      "src/app/answer-admission.ts",
    ],
  };
}
