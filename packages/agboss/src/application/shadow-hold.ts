import { cancelledErrorOf } from "../app/cancelled-run.js";
import { markedInterruptStrictOf } from "../app/interrupt-requests.js";
import type { ExecutionLeases, HeldExecutionLease } from "../app/execution-leases.js";
import { EXECUTION_LEASE } from "../app/lease-fence.js";
import { SHADOW_LEASE_TAKE } from "../app/queued-shadow.js";
import type {
  RateLimitLease,
  RateLimitRepository,
} from "../infrastructure/rate-limit.repository.js";
import type { QueuedRootExecution } from "../infrastructure/root-execution-queue.repository.js";

/**
 * What a running shadow is held by (#1665, ADR-0048): its own tree's lease, as a live root's — so an erasure of its source's
 * scope finds it, marks it and waits for it, and a worker that died is known by its lease — and its slot of
 * `maxConcurrentShadows`, renewed with the lease. After every renewal the marks of the tree and the state of the variant are
 * read: a cancelled one, or one whose variant was closed, is aborted at once.
 */

export interface ShadowHoldParts {
  readonly leases: Pick<ExecutionLeases, "tryHold" | "markedOf">;
  readonly rateLimits: Pick<RateLimitRepository, "renew" | "release">;
}

export interface ShadowHold {
  /** Aborted when the shadow has to stop: cancelled, its variant closed, its lease or its slot lost. */
  readonly signal: AbortSignal;
  readonly release: () => Promise<void>;
}

/** Why a claimed shadow does not begin: another holds its tree now, it was cancelled, or its slot ran out while it waited. */
export type ShadowRefusal = "locked" | "cancelled" | "stale";

/** Renews the slot with the lease and looks for a reason to stop; a store that cannot be read is asked at the next renewal. */
function watched(
  { leases, rateLimits }: ShadowHoldParts,
  { tenantId, executionId, threadId }: QueuedRootExecution,
  { lease, slot, isWanted }: { lease: HeldExecutionLease } & ShadowClaim,
): AbortSignal {
  const stop = new AbortController();
  const tree = { tenantId, rootExecutionId: executionId };
  lease.afterEachRenewal(async () => {
    try {
      const isStopped =
        (await markedInterruptStrictOf(leases, tree)) !== undefined ||
        !(await isWanted()) ||
        !(await rateLimits.renew(slot, EXECUTION_LEASE));
      if (isStopped) stop.abort(cancelledErrorOf(threadId));
    } catch {
      // asked again after the next renewal; the lease itself ends a shadow whose store is gone
    }
  });
  return AbortSignal.any([stop.signal, lease.signal]);
}

/** What a claimed shadow comes with: its slot, and whether its variant still runs. */
export interface ShadowClaim {
  readonly slot: RateLimitLease;
  readonly isWanted: () => Promise<boolean>;
}

/** The hold of a claimed shadow. The marks are read once the lease is taken: an erasure that marked it before finds it refused. */
export async function heldShadow(
  parts: ShadowHoldParts,
  row: QueuedRootExecution,
  claim: ShadowClaim,
): Promise<ShadowHold | ShadowRefusal> {
  const { leases, rateLimits } = parts;
  const tree = { tenantId: row.tenantId, rootExecutionId: row.executionId };
  const lease = await leases.tryHold(tree, SHADOW_LEASE_TAKE);
  if (lease === undefined) return "locked";
  try {
    const isMarked = (await markedInterruptStrictOf(leases, tree)) !== undefined;
    // a slot that expired while it waited may be another shadow's by now
    if (!isMarked && (await rateLimits.renew(claim.slot, EXECUTION_LEASE)))
      return {
        signal: watched(parts, row, { lease, ...claim }),
        release: async () => {
          await Promise.allSettled([rateLimits.release(claim.slot), lease.release()]);
        },
      };
    await Promise.allSettled([rateLimits.release(claim.slot), lease.release()]);
    return isMarked ? "cancelled" : "stale";
  } catch (error) {
    await lease.release();
    throw error;
  }
}
