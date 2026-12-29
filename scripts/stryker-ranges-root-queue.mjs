// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `root-queue-enqueue` shard (split from `root-queue`). */
export function rootQueueEnqueueShard() {
  return {
    configFile: "vitest.mutation-root-queue-enqueue.config.ts",
    mutate: [
      "src/app/enqueue.ts",
      "src/app/enqueue-recorded.ts",
      "src/app/enqueue-ended.ts",
      "src/app/enqueue-checks.ts",
      "src/app/enqueue-row.ts",
      "src/app/enqueue-id.ts",
      "src/app/queued-record.ts",
      "src/app/root-queue-payload.ts",
      "src/app/prepared-root.ts",
      "src/app/queued-root-end.ts",
      "src/run/queued-turn.ts",
      "src/app/refused-root.ts",
    ],
  };
}

/** The `root-queue-run` shard (split from `root-queue`). */
export function rootQueueRunShard() {
  return {
    configFile: "vitest.mutation-root-queue-run.config.ts",
    mutate: [
      "src/app/execution-role.ts",
      "src/app/role-refusal.ts",
      "src/application/foreground-calls.ts",
      "src/app/resume-calls.ts",
      "src/app/answer-recorded.ts",
      "src/app/root-moves.ts",
      "src/app/run-queued-root.ts",
      "src/app/known-thread.ts",
      "src/application/thread-routes.ts",
      "src/app/unbegun-root.ts",
      "src/app/queue-codec-unknown.ts",
      "src/app/queued-unreadable.ts",
      "src/a2a/server/a2a-enqueued-task.ts",
      "src/app/cancel-queued.ts",
      "src/app/cancel-queued-record.ts",
      "src/app/cancel-marked.ts",
      "src/app/parked-roots.ts",
      "src/app/pause-queued.ts",
      "src/app/unpause-unbegun.ts",
      "src/app/remote/root-parked.ts",
    ],
  };
}

/** The `root-queue-workers` shard (split from `root-queue`). */
export function rootQueueWorkersShard() {
  return {
    configFile: "vitest.mutation-root-queue-workers.config.ts",
    mutate: [
      "src/app/remote/root-skips.ts",
      "src/app/remote/root-workers.ts",
      "src/app/remote/root-claim-look.ts",
      "src/app/remote/root-eligibility.ts",
      "src/app/remote/root-stuck.ts",
      "src/app/remote/root-hold-back.ts",
      "src/app/remote/refused-roots.ts",
      "src/app/remote/root-queue-watch.ts",
      "src/app/remote/nobodys-call.ts",
      "src/app/remote/root-leftovers.ts",
      "src/app/remote/newer-format-once.ts",
      "src/application/root-worker-start.ts",
      "src/application/stopped-timers.ts",
    ],
  };
}

/** The `root-queue-memory-ops` shard (split from `root-queue`). */
export function rootQueueMemoryOpsShard() {
  return {
    configFile: "vitest.mutation-root-queue-memory-ops.config.ts",
    mutate: [
      "src/infrastructure/root-claim.ts",
      "src/infrastructure/in-memory-root-execution-queue.repository.ts",
      "src/infrastructure/in-memory-root-queue-ops.ts",
    ],
  };
}

/** The `root-queue-memory-variants` shard (split from `root-queue`). */
export function rootQueueMemoryVariantsShard() {
  return {
    configFile: "vitest.mutation-root-queue-memory-variants.config.ts",
    mutate: [
      "src/infrastructure/in-memory-root-over.ts",
      "src/infrastructure/in-memory-root-queue-variants.ts",
      "src/infrastructure/in-memory-root-queue-parked.ts",
    ],
  };
}

/** The `root-queue-sqlite` shard (split from `root-queue`). */
export function rootQueueSqliteShard() {
  return {
    configFile: "vitest.mutation-root-queue-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-root-execution-queue.repository.ts",
      "src/infrastructure/sqlite/sqlite-root-over.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-claim.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-reads.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-rows.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-skips.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-save.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-variants.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-withdraw.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-parked.ts",
    ],
  };
}

export * from "./stryker-ranges-queue-fairness.mjs";
