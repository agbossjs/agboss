import type { QueuedChildExecution } from "../../../infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../../infrastructure/execution-record.repository.js";
import type { ExecutionTreeRepository } from "../../../infrastructure/execution-tree.repository.js";

/** Reserved tree key recording that a child claim parked without finishing (cross-process `AfterStep` wake). */
export const childParkedKeyOf = (executionId: string, claimedAt: Date): string =>
  `@agboss/child-parked/${executionId}/${String(claimedAt.getTime())}`;

interface ParkedCheckSite {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  readonly executionId: string;
  readonly children: {
    readonly trees?: Pick<ExecutionTreeRepository, "findByIdInTree"> | undefined;
    readonly stoppedAfterStep?: (() => Error | undefined) | undefined;
  };
}

/** Whether a child claim parked in another process (only read once the parent has a deferred stop/pause). */
export async function didChildPark(
  site: ParkedCheckSite,
  row: QueuedChildExecution | undefined,
  wasAborted: boolean,
): Promise<boolean> {
  if (wasAborted) return true;
  const { trees, stoppedAfterStep } = site.children;
  if (
    trees === undefined ||
    row?.status !== ExecutionRecordStatus.Running ||
    row.claimedAt === undefined ||
    stoppedAfterStep?.() === undefined
  )
    return false;
  const tree = { tenantId: site.tenantId, rootExecutionId: site.rootExecutionId };
  return (
    (await trees
      .findByIdInTree(tree, childParkedKeyOf(site.executionId, row.claimedAt))
      .catch(() => undefined)) !== undefined
  );
}

const isRowSettled = (row: QueuedChildExecution | undefined): boolean =>
  row === undefined ||
  row.status === ExecutionRecordStatus.Answered ||
  row.status === ExecutionRecordStatus.Failed ||
  row.status === ExecutionRecordStatus.Paused;

/** Updates `childLeft` after a wait tick and throws the deferred stop/pause once the child is no longer in flight. */
export async function checkStoppedWaiting(
  site: ParkedCheckSite,
  row: QueuedChildExecution | undefined,
  prevLeft: boolean,
  wasAborted: boolean,
): Promise<boolean> {
  const childLeft = prevLeft || (await didChildPark(site, row, wasAborted));
  const stopped = childLeft && !isRowSettled(row) ? site.children.stoppedAfterStep?.() : undefined;
  if (stopped !== undefined) throw stopped;
  return childLeft;
}
