import { errorRecordOf } from "../../core/error-record.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import type { LossParts } from "./child-losses.js";
import { childTakeOf } from "./child-registry.js";

/** What takes a queued child's own lease. */
export interface ChildTakeParts extends LossParts {
  readonly queue: ChildExecutionQueueRepository;
  readonly leases: Pick<ExecutionLeases, "tryHold">;
  readonly log: FrameworkLog;
}

/**
 * The one way to take a queued child's own lease (#1850); `undefined` while another holds it. After a worker that was lost,
 * what it had under way is written down first (`child-losses.ts`): the holder need not know of the loss and releases the
 * lease as usual, whether it ran something or not. A loss that cannot be written gives no lease: it runs out, and the next
 * take is told again.
 */
export function takeChildLease(
  parts: ChildTakeParts,
  row: QueuedChildExecution,
  isReclaim: boolean,
): Promise<HeldExecutionLease | undefined> {
  const { tenantId, executionId } = row;
  const onLost = async (isUnreadable: boolean): Promise<void> => {
    try {
      const { lossKept } = await lazyLoad(import("./child-losses.js"));
      await lossKept(parts, row, isUnreadable);
    } catch (error) {
      parts.log.warn(
        "child-queue.failed",
        `the worker of child execution ${executionId} was lost and that could not be written down (${errorRecordOf(error).code}): the child waits until its lease runs out once more`,
        { executionId, tenantId },
      );
      throw error;
    }
  };
  // a queued row is no claim of anybody's: a worker that claims it meanwhile is refused the lease
  const isQueued = row.status === ExecutionRecordStatus.Queued;
  const take = childTakeOf(parts.queue, row, isReclaim);
  return parts.leases.tryHold(
    { tenantId, rootExecutionId: executionId },
    // a reclaim reads the child next (`child-takeover.ts`)
    {
      ...take,
      isReading: isReclaim,
      onLost,
      ...(isQueued ? { isOver: () => Promise.resolve(false) } : {}),
    },
  );
}
