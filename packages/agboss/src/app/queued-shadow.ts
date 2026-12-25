import { z } from "zod";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import type { RateLimitLease } from "../infrastructure/rate-limit.repository.js";
import type { ExecutionLeases, LeaseTake } from "./execution-leases.js";

/** A shadow dry-run keeps no record or undoable steps (#1665): its lease take reports no loss. */
export const SHADOW_LEASE_TAKE: LeaseTake = {
  reason: LeaseTakeoverReason.Recovered,
  onLost: () => Promise.resolve(),
};

/** Whether a shadow dry-run currently holds its lease (a free lease is probed and released at once). */
export async function isShadowHeld(
  leases: Pick<ExecutionLeases, "tryHold">,
  tree: ExecutionTree,
): Promise<boolean> {
  const free = await leases.tryHold(tree, SHADOW_LEASE_TAKE);
  await free?.release();
  return free === undefined;
}

/** What the payload of a queued shadow (#1665) keeps beside its input: the slot it holds and the live execution it mirrors. */
export interface QueuedShadow {
  readonly slot: RateLimitLease;
  readonly sourceExecutionId: string;
}

export const QueuedShadowSchema = z.object({
  slot: z.object({
    key: z.string(),
    slotId: z.string(),
    holderInstanceId: z.string(),
    expiresAt: z.coerce.date(),
  }),
  sourceExecutionId: z.string(),
});
