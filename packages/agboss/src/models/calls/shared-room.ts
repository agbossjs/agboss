import type {
  RateLimitLease,
  RateLimitRepository,
} from "../../infrastructure/rate-limit.repository.js";
import { minutes } from "../../units/index.js";
import type { RateLimitPolicy } from "../policies/rate-limit-policy.js";
import { SLOT_LEASE } from "./gate-pass.js";
import type { Waiter } from "./gate-waiter.js";

/** The shared caps of a provider in `RateLimitRepository`, asked for one waiting call (#266). */

/** The window of `perMinute`. */
export const WINDOW = minutes(1);

/** The keys of a provider's caps. */
export type CapKeys = Readonly<Record<"slots" | "calls" | "tokens" | "cooldown", string>>;

/** Whose caps, and where they are counted. */
export interface SharedCaps {
  readonly rateLimits: RateLimitRepository;
  readonly policy: RateLimitPolicy;
  readonly keys: CapKeys;
}

/** Whether a call may go now, and the slot it took. */
export type Room =
  { readonly kind: "granted"; readonly lease?: RateLimitLease } | { readonly kind: "full" };

const FULL: Room = { kind: "full" };

const granted = (lease: RateLimitLease | undefined): Room =>
  lease === undefined ? { kind: "granted" } : { kind: "granted", lease };

/** `perMinute.tokens`: whether the window's used tokens are below the limit (or none is set). */
async function tokensLeft({ rateLimits, policy, keys }: SharedCaps): Promise<boolean> {
  const { tokens } = policy.perMinute;
  if (tokens === undefined) return true;
  const used = await rateLimits.addToWindow(keys.tokens, 0, WINDOW);
  return (used ?? 0) < tokens;
}

/** A `maxConcurrentCalls` slot (no lease without that limit); full while every slot is taken. */
async function slotOf({ rateLimits, policy, keys }: SharedCaps): Promise<Room> {
  const max = policy.maxConcurrentCalls;
  if (max === undefined) return granted(undefined);
  const lease = await rateLimits.acquire(keys.slots, max, SLOT_LEASE);
  return lease === undefined ? FULL : granted(lease);
}

/** `perMinute.calls`: the call counted in the window, or `false` when the window is full. */
async function isCallCounted({ rateLimits, policy, keys }: SharedCaps): Promise<boolean> {
  const { calls } = policy.perMinute;
  if (calls === undefined) return true;
  return (await rateLimits.addToWindow(keys.calls, 1, WINDOW, calls)) !== undefined;
}

/** The shared caps for one call: tokens used below the limit, a free slot, a call left. */
export async function sharedRoomFor(
  caps: SharedCaps,
  waiter: Pick<Waiter, "isSettled">,
): Promise<Room> {
  if (!(await tokensLeft(caps))) return FULL;
  const slot = await slotOf(caps);
  if (slot.kind === "full") return FULL;
  if (waiter.isSettled() || (await isCallCounted(caps))) return slot;
  if (slot.lease !== undefined) await caps.rateLimits.release(slot.lease);
  return FULL;
}
