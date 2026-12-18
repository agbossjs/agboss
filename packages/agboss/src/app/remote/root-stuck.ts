import type { Clock } from "../../infrastructure/clock.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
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

/** Puts a `Running` row back when its claimer never began the root: its record is missing or still `queued`. */
async function requeuedIfNeverBegun(
  parts: StuckRootParts,
  row: QueuedRootExecution,
  cutoff: number,
  running: ReadonlySet<string>,
): Promise<void> {
  const { claimedAt } = row;
  if (claimedAt === undefined || claimedAt.getTime() > cutoff) return;
  if (running.has(treeKeyOf(row.tenantId, row.executionId))) return;
  const record = await parts.records.findByTenantIdAndRunId(row.tenantId, row.executionId);
  if (record !== undefined && record.status !== QUEUED) return;
  await parts.queue.requeueIfClaimed(row.tenantId, row.executionId, claimedAt);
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
      for (const row of page.items) await requeuedIfNeverBegun(parts, row, cutoff, running);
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
