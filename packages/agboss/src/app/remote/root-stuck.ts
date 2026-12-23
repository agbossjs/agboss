import { SHADOW_LEASE } from "../queued-shadow.js";
import type { Clock } from "../../infrastructure/clock.js";
import {
  ExecutionRecordStatus,
  type ExecutionRecordRepository,
} from "../../infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../infrastructure/in-memory-database.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { EXECUTION_LEASE } from "../lease-fence.js";

/** How many `Running` rows one sweep's look reads. */
const STUCK_PAGE = 100;

/** What the look at stuck roots reads. */
export interface StuckRootParts {
  readonly queue: RootExecutionQueueRepository;
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  readonly clock: Clock;
  readonly log: FrameworkLog;
}

/** A record's status is text: it may be compared with this. */
const QUEUED = "queued";

/** The row's status for a root whose record is over or rests: what its claimer would have written had it lived. */
const ENDED_AS: Readonly<Record<string, ExecutionRecordStatus | undefined>> = {
  [ExecutionRecordStatus.Answered]: ExecutionRecordStatus.Answered,
  [ExecutionRecordStatus.Guarded]: ExecutionRecordStatus.Answered,
  [ExecutionRecordStatus.Paused]: ExecutionRecordStatus.Paused,
  [ExecutionRecordStatus.Failed]: ExecutionRecordStatus.Failed,
  [ExecutionRecordStatus.Stopped]: ExecutionRecordStatus.Stopped,
  [ExecutionRecordStatus.Cancelled]: ExecutionRecordStatus.Cancelled,
};

/**
 * Settles a `Running` row older than the lease whose root is not at work in this instance: its record is missing or still
 * `queued` (the claimer never began it) — the row goes back to the queue; its record is over or rests (a claimer died after it
 * began, and the recovery sweep continued the tree) — the row is ended as the record says, so it is never `Running` for ever;
 * its record `running` — a holder moves it, left alone.
 */
async function settledIfAbandoned(
  parts: StuckRootParts,
  row: QueuedRootExecution,
  cutoff: number,
  running: ReadonlySet<string>,
): Promise<void> {
  const { claimedAt } = row;
  if (claimedAt === undefined || claimedAt.getTime() > cutoff) return;
  if (running.has(treeKeyOf(row.tenantId, row.executionId))) return;
  if (row.isShadowDryRun === true) {
    // a shadow (#1665) keeps no record, so another instance may be at it: only past its lease is its worker gone, and then it is over
    if (claimedAt.getTime() <= parts.clock.now().getTime() - SHADOW_LEASE)
      await parts.queue.completeIfClaimed(
        ...([row.tenantId, row.executionId, claimedAt, ExecutionRecordStatus.Failed] as const),
      );
    return;
  }
  const record = await parts.records.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record === undefined || record.status === QUEUED) {
    await parts.queue.requeueIfClaimed(row.tenantId, row.executionId, claimedAt);
    return;
  }
  const ended = ENDED_AS[record.status];
  if (ended !== undefined)
    await parts.queue.completeIfClaimed(row.tenantId, row.executionId, claimedAt, ended);
}

/**
 * The sweep's look at the `Running` rows (#1614): one older than the lease whose worker never began the root — the claimer
 * died between the claim and the record's move — goes back to the queue. A root at work in this instance (`running`, by tree
 * key) is left alone, and so is one whose record moved on (the recovery sweep continues it).
 */
export async function requeuedStuckRoots(
  parts: StuckRootParts,
  running: ReadonlySet<string>,
): Promise<void> {
  try {
    const cutoff = parts.clock.now().getTime() - EXECUTION_LEASE;
    let page = await parts.queue.findRunningByStatus(STUCK_PAGE);
    for (;;) {
      for (const row of page.items) await settledIfAbandoned(parts, row, cutoff, running);
      if (page.nextCursor === undefined) return;
      page = await parts.queue.findRunningByStatus(STUCK_PAGE, page.nextCursor);
    }
  } catch (error) {
    parts.log.warn(
      "root-queue.failed",
      `the running roots could not be read: ${String(error)}`,
      {},
    );
  }
}
