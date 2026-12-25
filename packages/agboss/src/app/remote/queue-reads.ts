import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import type { QueueFairnessWiring } from "./queue-fairness-wiring.js";

/** What a claimer reads the queue with: what the build may continue (#1465) and what the tenants' share asks (#1616). */
export interface QueueReadParts {
  readonly queue: ChildExecutionQueueRepository;
  readonly log: FrameworkLog;
  readonly eligibility?: (() => Promise<ChildClaimEligibility>) | undefined;
  readonly fairness?: QueueFairnessWiring | undefined;
}

/** `read`, or `otherwise` when the queue cannot be read now: it is logged, and the next look reads it again. */
async function readOr<T>(log: FrameworkLog, read: () => Promise<T>, otherwise: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    log.warn("child-queue.failed", `the child queue could not be read: ${String(error)}`, {});
    return otherwise;
  }
}

/** The queued `IsolatedWorker` children a supervisor may start processes for. */
export const queuedIsolatedRows = (
  { queue, log, eligibility, fairness }: QueueReadParts,
  limit: number,
): Promise<readonly QueuedChildExecution[]> =>
  readOr(
    log,
    async () =>
      queue.findQueuedIsolatedWorkerChildren(
        limit,
        await eligibility?.(),
        fairness?.isSplitCounted === true ? await fairness.claimFor("child") : fairness?.claim(),
      ),
    [],
  );

/** One claim of a look: what the build may continue (#1465) and what the tenants' share asks (#1616) go to the store's one atomic claim. */
export const claimedChild = ({
  queue,
  log,
  eligibility,
  fairness,
}: QueueReadParts): Promise<QueuedChildExecution | undefined> =>
  readOr(
    log,
    async () => {
      const mayClaim = await eligibility?.();
      const claimWith = (share?: QueueClaimFairness) =>
        queue.claimFirstByStatusQueuedOrderByDepthDesc(mayClaim, share);
      const claimed = await (fairness?.claimed("child", claimWith) ?? claimWith());
      if (claimed === undefined) await fairness?.skippedWhileWaiting("child", queue);
      return claimed;
    },
    undefined,
  );
