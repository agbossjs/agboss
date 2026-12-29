import { claimCodecsOf } from "../../infrastructure/root-claim.js";
import type { QueuedRootExecution } from "../../infrastructure/root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../infrastructure/tenant-fairness.js";
import type { RootWorkerParts } from "./root-worker-parts.js";
import type { RefusedRoots } from "./refused-roots.js";
import { skipsLogged, type BlockedRoots, type SkippedRoots } from "./root-skips.js";

/** The refused roots wait too, and for no other build (#1609). */
const withRefused = (
  { count, unreadSince }: SkippedRoots,
  refused: Pick<RefusedRoots, "since" | "behind">,
): SkippedRoots => ({
  count: count + refused.since.length,
  unreadSince: [...unreadSince, ...refused.since],
  behind: (enough) => refused.behind(enough),
});

/**
 * One claim of a root worker's look (#1614): what its build may start (#1465), what it can read (#1689), which roots it refused (#1609) and what the tenants'
 * share asks (#1616) go to the queue's one atomic claim. A claim that finds nothing logs the rows it skipped for a codec, counts a
 * look a tenant's cap held back and tells `blocked` of the roots another build must start — not of those a cap holds, which wait
 * for a place and not for a build; a queue that cannot be read is warned of and counts as empty. The queue tells of a cap for its rows
 * as a whole, so beside a tenant at its cap that warning may name one root too many, or come only once a place is free (#1901).
 */
export async function claimedByLook(
  parts: RootWorkerParts,
  blocked: Pick<BlockedRoots, "look" | "told">,
  refused: Pick<RefusedRoots, "current" | "since" | "behind">,
): Promise<QueuedRootExecution | undefined> {
  try {
    const eligibility = await parts.eligibility?.();
    const codecs = claimCodecsOf(parts.codec, parts.clock);
    const claimWith = (fairness?: QueueClaimFairness) =>
      parts.queue.claimNextQueued(eligibility, codecs, fairness, refused.current());
    const claimed = await (parts.fairness?.claimed("root", claimWith) ?? claimWith());
    if (claimed !== undefined) return claimed;
    const skipped = await skipsLogged(parts, codecs, blocked.told);
    const isCapped = await parts.fairness?.skippedWhileWaiting("root", parts.queue);
    // with no filter of its build's the claim leaves no root to another build
    if (eligibility !== undefined && isCapped !== true)
      await blocked.look(withRefused(skipped, refused));
    return undefined;
  } catch (error) {
    parts.log.warn("root-queue.failed", `the root queue could not be read: ${String(error)}`, {});
    return undefined;
  }
}
