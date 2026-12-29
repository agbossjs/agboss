import type { ChildClaimEligibility } from "../../infrastructure/child-claim.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { QueueFairnessWiring } from "./queue-fairness-wiring.js";

/** What says whether a child waits for this very instance: the queue, and the filters of the instance's own claims. */
export interface ChildrenWaitParts {
  readonly childQueue: Pick<
    ChildExecutionQueueRepository,
    "countByStatus" | "hasClaimable" | "findQueuedIsolatedWorkerChildren"
  >;
  /** Whether this instance claims children at all: `false` when none of its workflows launches one that is queued. */
  readonly runsChildren?: boolean | undefined;
  /** What this instance's build may claim of the children (#1465); absent: no filter. */
  readonly childEligibility?: (() => Promise<ChildClaimEligibility>) | undefined;
  /** Whether this instance starts processes for `IsolatedWorker` children; else one of them never waits for it. */
  readonly runsIsolated?: boolean | undefined;
  readonly fairness?: QueueFairnessWiring | undefined;
}

/**
 * Whether a child waits that this instance could claim now (#1614, #1616): it goes before any root. One that only another build, another
 * instance or nobody may claim is not this instance's to wait for (#1609): its roots would stand still for as long as that child is there.
 */
export async function childrenWait(parts: ChildrenWaitParts): Promise<boolean> {
  const { childQueue, fairness } = parts;
  if (parts.runsChildren === false) return false;
  try {
    if ((await childQueue.countByStatus()).queued === 0) return false;
    const eligibility = await parts.childEligibility?.();
    const share = await fairness?.askedFor("child");
    if (await childQueue.hasClaimable(eligibility, share)) return true;
    if (parts.runsIsolated !== true) return false;
    return (await childQueue.findQueuedIsolatedWorkerChildren(1, eligibility, share)).length > 0;
  } catch {
    return false;
  }
}
