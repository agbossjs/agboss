import {
  ExecutionHistoryStatus,
  type ExecutionHistoryRepository,
} from "./execution-history.repository.js";
import type { Expiry } from "./expiry.js";
import { endedTreeOf } from "./ended-tree.js";
import type { ExecutionRecordRepository } from "./execution-record.repository.js";
import { hours, type Milliseconds } from "../units/index.js";

/**
 * How long a `Running` header row of the history stands before the sweep looks at it (#1030): a
 * record is written before the header, so a root that is neither moving nor resting for this long
 * has left it behind (a crash, a failed save).
 */
export const RUNNING_HEADER_GRACE: Milliseconds = hours(1);

/** How many header rows one query of the reconciliation reads. */
const RUNNING_PER_PAGE = 200;

/**
 * The `Running` header rows of the history whose root is no longer live: its record ended, or is
 * gone. A row whose root is `running` or `paused` stays; one that left `Running` meanwhile is
 * never removed (`deleteRunning` decides again in the store). The number removed.
 */
export async function reconcileRunningHeaders(
  history: ExecutionHistoryRepository,
  records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">,
  cutoff: Date,
): Promise<number> {
  const ended = endedTreeOf(records);
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await history.query({
      from: new Date(0),
      to: cutoff,
      status: [ExecutionHistoryStatus.Running],
      limit: RUNNING_PER_PAGE,
      cursor,
    });
    for (const { tenantId, executionId } of page.items) {
      const tree = { tenantId, rootExecutionId: executionId };
      const isGone = (await records.findByTenantIdAndRunId(tenantId, executionId)) === undefined;
      if ((isGone || (await ended(tree))) && (await history.deleteRunning(tenantId, executionId)))
        removed += 1;
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return removed;
}

/** The sweep's look at the header rows: those whose root no longer runs are removed after the grace. */
export const runningHeadersExpiry = ({
  executionHistory,
  treeRecords,
}: {
  readonly executionHistory?: ExecutionHistoryRepository | undefined;
  readonly treeRecords?: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId"> | undefined;
}): Expiry => ({
  what: "the history rows of executions that no longer run",
  remove:
    executionHistory &&
    treeRecords &&
    ((cutoff) => reconcileRunningHeaders(executionHistory, treeRecords, cutoff)),
  retention: RUNNING_HEADER_GRACE,
});
