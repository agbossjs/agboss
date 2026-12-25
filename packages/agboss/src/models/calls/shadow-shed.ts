import {
  currentShadowRun,
  notComparedAs,
  type ShadowRun,
  type ShedReason,
} from "../../experiments/shadow-run.js";
import type { RateLimitLease } from "../../infrastructure/rate-limit.repository.js";
import { ModelCallError } from "../circuit-breaker.js";
import type { RateLimitPolicy } from "../policies/rate-limit-policy.js";
import { SLOT_LEASE, type GatePass } from "./gate-pass.js";
import { WINDOW, type SharedCaps } from "./shared-room.js";

/**
 * The model calls of a shadow run give way to live traffic (#1665, ADR-0048): a shadow call without comfortable room is shed at
 * once — it never waits, retries a 429, takes a half-open breaker's probe or tells the breaker anything — and once one call of a
 * shadow run was shed, the run sends nothing more: what it was to compare is lost already.
 */

/** The runs a call of was shed, and why the first one was. */
const shedRuns = new WeakMap<ShadowRun, ShedReason>();

const WHY: Readonly<Record<ShedReason, string>> = {
  rate_limit: "the provider is close to its limit",
  circuit_open: "the provider's breaker is not closed",
};

/** The error of a shadow call to `provider` that is not made; the run is told the first time. */
export function shedOf(run: ShadowRun, provider: string, reason: ShedReason): ModelCallError {
  if (!shedRuns.has(run)) {
    shedRuns.set(run, reason);
    notComparedAs(run, reason);
    run.onShed?.(reason);
  }
  return new ModelCallError({
    code: "model.shadow-shed",
    provider,
    message: `${provider} is left to live traffic: ${WHY[reason]}; the shadow run is dropped`,
  });
}

/** The shadow run the code is in, when it may still make a call; throws for one that was shed. */
export function shadowCallOf(provider: string): ShadowRun | undefined {
  const run = currentShadowRun();
  const reason = run === undefined ? undefined : shedRuns.get(run);
  if (run !== undefined && reason !== undefined) throw shedOf(run, provider, reason);
  return run;
}

/** What a gate shows of itself for a shadow call. */
export interface ShadowRoom extends SharedCaps {
  /** Whether a live call of this instance waits for room there is none of. */
  readonly isFull: boolean;
  /** The calls in flight of this instance, and how many it lets in now. */
  readonly inFlight: number;
  readonly allowed: number;
}

/** The part of a per-minute limit a shadow may find used and still be let in. */
const usableOf = (limit: number, { shadowShedding }: RateLimitPolicy): number =>
  Math.floor(limit - limit * shadowShedding.belowHeadroom);

/** The `maxConcurrentCalls` slots a shadow may take one of: it is let in while fewer than `atConcurrency` of them are held. */
const shadowSlotsOf = (max: number, { shadowShedding }: RateLimitPolicy): number =>
  Math.ceil(max * shadowShedding.atConcurrency);

/** Whether the provider has room to spare for a shadow, before a slot is taken. */
async function hasShadowRoom(room: ShadowRoom): Promise<boolean> {
  const { rateLimits, policy, keys } = room;
  if (room.isFull || room.inFlight >= shadowSlotsOf(room.allowed, policy)) return false;
  if ((await rateLimits.pausedUntil(keys.cooldown)) !== undefined) return false;
  const { tokens } = policy.perMinute;
  if (tokens === undefined) return true;
  const used = (await rateLimits.addToWindow(keys.tokens, 0, WINDOW)) ?? 0;
  return used <= usableOf(tokens, policy);
}

/** The call counted in the minute's window, or `false` when it would leave the live calls too little of it. */
async function isCallCounted({ rateLimits, policy, keys }: ShadowRoom): Promise<boolean> {
  const { calls } = policy.perMinute;
  if (calls === undefined) return true;
  const most = Math.min(calls, usableOf(calls, policy) + 1);
  return (await rateLimits.addToWindow(keys.calls, 1, WINDOW, most)) !== undefined;
}

/** The pass of a shadow's call, `held` over the slot it takes (none without `maxConcurrentCalls`); sheds the run when there is no room to spare. */
export async function shadowPassOf(
  run: ShadowRun,
  provider: string,
  room: ShadowRoom,
  held: (lease: RateLimitLease | undefined) => GatePass,
): Promise<GatePass> {
  const { rateLimits, policy, keys } = room;
  const max = policy.maxConcurrentCalls;
  if (!(await hasShadowRoom(room))) throw shedOf(run, provider, "rate_limit");
  const lease =
    max === undefined
      ? undefined
      : await rateLimits.acquire(keys.slots, shadowSlotsOf(max, policy), SLOT_LEASE);
  if (max !== undefined && lease === undefined) throw shedOf(run, provider, "rate_limit");
  if (await isCallCounted(room)) return held(lease);
  if (lease !== undefined) await rateLimits.release(lease);
  throw shedOf(run, provider, "rate_limit");
}
