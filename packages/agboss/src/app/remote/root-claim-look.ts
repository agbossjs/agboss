import { claimCodecsOf } from "../../infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import type { RootWorkerParts } from "./root-workers.js";
import { skipsLogged } from "./root-skips.js";

/**
 * One claim of a root worker's look (#1614): what its build may start (#1465), what it can read (#1689) and what the tenants'
 * share asks (#1616) go to the queue's one atomic claim. A claim that finds nothing logs the rows it skipped for a codec and
 * counts a look a tenant's cap held back; a queue that cannot be read is warned of and counts as empty.
 */
export async function claimedByLook(
  parts: RootWorkerParts,
): Promise<QueuedRootExecution | undefined> {
  try {
    const eligibility = await parts.eligibility?.();
    const codecs = claimCodecsOf(parts.codec, parts.clock);
    const claimWith = (fairness?: QueueClaimFairness) =>
      parts.queue.claimNextQueued(eligibility, codecs, fairness);
    const claimed = await (parts.fairness?.claimed("root", claimWith) ?? claimWith());
    if (claimed !== undefined) return claimed;
    if (codecs !== undefined) await skipsLogged(parts, codecs);
    await parts.fairness?.skippedWhileWaiting("root", parts.queue);
    return undefined;
  } catch (error) {
    parts.log.warn("root-queue.failed", `the root queue could not be read: ${String(error)}`, {});
    return undefined;
  }
}
