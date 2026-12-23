import { z } from "zod";
import type { RateLimitLease } from "../infrastructure/rate-limit.repository.js";
import { hours, type Milliseconds } from "../units/index.js";

/** What the payload of a queued shadow (#1665) keeps beside its input: the slot it holds and the live execution it mirrors. */
export interface QueuedShadow {
  readonly slot: RateLimitLease;
  readonly sourceExecutionId: string;
}

/**
 * How long a shadow holds its slot of `maxConcurrentShadows` without a renewal: from its queueing to its claim, and again from
 * there to its end — so a shadow that waited longer is dropped, one that runs longer is ended, and a worker that died gives the
 * slot back after it.
 */
export const SHADOW_LEASE: Milliseconds = hours(1);

export const QueuedShadowSchema = z.object({
  slot: z.object({
    key: z.string(),
    slotId: z.string(),
    holderInstanceId: z.string(),
    expiresAt: z.coerce.date(),
  }),
  sourceExecutionId: z.string(),
});
