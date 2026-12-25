// #1890: a root paused before it began: the mark, its row parked and queued again, what a crash left between the two
const PARKED_ROOTS = [
  "src/app/parked-roots.ts",
  "src/app/pause-queued.ts",
  "src/app/unpause-unbegun.ts",
  "src/app/remote/root-parked.ts",
  "src/infrastructure/in-memory-root-queue-parked.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-parked.ts",
];

/** The rows of the queue in the two stores. */
const ROW_STORES = [
  "src/infrastructure/root-claim.ts",
  "src/infrastructure/in-memory-root-execution-queue.repository.ts",
  "src/infrastructure/in-memory-root-over.ts",
  "src/infrastructure/in-memory-root-queue-ops.ts",
  // #1665: a variant's queued roots — released to control as plain roots, a pin its build cannot start, the count nothing waits behind
  "src/infrastructure/in-memory-root-queue-variants.ts",
  "src/infrastructure/sqlite/sqlite-root-execution-queue.repository.ts",
  "src/infrastructure/sqlite/sqlite-root-over.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-claim.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-reads.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-rows.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-save.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-variants.ts",
  "src/infrastructure/sqlite/sqlite-root-queue-withdraw.ts",
];

/**
 * The `root-queue` shard (#1614, ADR-0045): a root execution accepted into the durable queue and run by a worker — the
 * checks and the order of `app.enqueue`, the business key's row, the sealed payload (its AAD binds the row), the queued
 * record written once by whoever comes first, the worker's claim (children first, eligibility by build, one claim, a
 * requeued lost lease, a stuck claim), the cancel of a queued root, the roles' refusals, and the two stores' rows (claim,
 * withdraw, replay, erased). A root run twice, a cancelled root run, a payload opened for another row or a replay that
 * reopens a cancelled root is a guarantee broken: no mutant lives.
 */
export function rootQueueShard() {
  return {
    configFile: "vitest.mutation-root-queue.config.ts",
    mutate: [
      "src/app/execution-role.ts",
      "src/app/role-refusal.ts",
      "src/application/foreground-calls.ts",
      "src/app/enqueue.ts",
      "src/app/enqueue-recorded.ts",
      "src/app/enqueue-ended.ts",
      "src/app/enqueue-checks.ts",
      "src/app/enqueue-row.ts",
      "src/app/queued-record.ts",
      "src/app/resume-calls.ts",
      "src/app/root-queue-payload.ts",
      "src/app/root-moves.ts",
      "src/app/run-queued-root.ts",
      // #1895: the payload opened under the lease; #1850: how a row ends whose record another moved, or whose root cannot start
      "src/app/prepared-root.ts",
      "src/app/queued-root-end.ts",
      // #1609: what a root spent before its first checkpoint, told to its record
      "src/run/queued-turn.ts",
      "src/app/cancel-queued.ts",
      "src/app/cancel-queued-record.ts",
      "src/app/known-thread.ts",
      "src/application/thread-routes.ts",
      "src/app/refused-root.ts",
      "src/app/enqueue-id.ts",
      "src/app/unbegun-root.ts",
      ...PARKED_ROOTS,
      // #1689: a payload codec no worker reads — the row waits, then its root fails `queue.codec-unknown`; what a look tells of the rows it skipped
      "src/app/queue-codec-unknown.ts",
      "src/app/queued-unreadable.ts",
      "src/app/remote/root-skips.ts",
      "src/app/cancel-marked.ts",
      "src/a2a/server/a2a-enqueued-task.ts",
      "src/app/remote/root-workers.ts",
      "src/app/remote/root-claim-look.ts",
      "src/app/remote/root-eligibility.ts",
      "src/app/remote/root-stuck.ts",
      // #1609: a root no store answers for waits outside the queue; a record nobody ended
      "src/app/remote/root-hold-back.ts",
      "src/app/remote/{root-queue-watch,nobodys-call}.ts",
      "src/app/remote/root-leftovers.ts",
      "src/app/remote/newer-format-once.ts",
      "src/application/root-worker-start.ts",
      "src/application/stopped-timers.ts",
      ...ROW_STORES,
    ],
  };
}

export * from "./stryker-ranges-queue-fairness.mjs";
