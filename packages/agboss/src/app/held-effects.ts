import {
  isToSettle,
  shownEffect,
  unknownEffectsOf,
  type KeptEffect,
  type UnknownEffect,
} from "../flow/runtime/compensation/unknown-effects.js";
import { HoldReason, type HeldTree } from "../infrastructure/execution-hold.js";
import { StoreError } from "../core/error-families/store-errors.js";
import type { OutboundCallRecord } from "../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../infrastructure/outbound-call-status.js";
import { asksOf } from "./calls-asked.js";
import type { HoldSurface } from "./hold-commands.js";

/**
 * A tree held because nobody knows whether calls of it were carried out (#1843): the hold ends by itself once each call
 * ended — by an operator's word, a late answer, or another execution that reconciled it. The step then runs again and
 * reads how its call ended; nothing is sent for it.
 */

type CallsAt = Pick<HoldSurface, "trees" | "calls">;

/** The stored call; `undefined`: none is found, or what is stored of it cannot be read. */
export async function readableCallOf(
  calls: NonNullable<HoldSurface["calls"]>,
  tenantId: string,
  callId: string,
): Promise<OutboundCallRecord | undefined> {
  try {
    return await calls.findByTenantIdAndIdempotencyKey(tenantId, callId);
  } catch (error) {
    if (error instanceof StoreError.UnreadableRecord) return undefined;
    throw error;
  }
}

/**
 * Whether the effect is still unknown: an action always, a call until its record says how it ended. A call without a readable
 * record is unknown too: nothing says that it was not carried out, so a person looks and lifts. An erasure takes the
 * tree's list of effects with its calls, so none of an erased tree comes here.
 */
async function isUnknown(
  { calls }: Pick<HoldSurface, "calls">,
  tenantId: string,
  { callId, needsUndoByHand }: UnknownEffect,
): Promise<boolean> {
  if (callId === undefined || needsUndoByHand === true || calls === undefined) return true;
  const found = await readableCallOf(calls, tenantId, callId);
  return found === undefined || found.status === OutboundCallStatus.Pending;
}

/** The effects whose outcome is still unknown: without the calls that ended since. */
export async function stillUnknown<TEffect extends UnknownEffect>(
  at: Pick<HoldSurface, "calls">,
  tenantId: string,
  effects: readonly TEffect[],
): Promise<readonly TEffect[]> {
  const unknown = await Promise.all(effects.map((effect) => isUnknown(at, tenantId, effect)));
  return effects.filter((_, place) => unknown[place]);
}

/** The effect as a person is shown it, with how often it was asked about. */
async function shownWithAsks(
  at: Parameters<typeof asksOf>[0],
  effect: KeptEffect,
): Promise<UnknownEffect> {
  const shown = shownEffect(effect);
  if (effect.callId === undefined || effect.isAskable !== true) return shown;
  const { times } = await asksOf(at, effect.callId);
  return times === 0 ? shown : { ...shown, timesAsked: times };
}

/** The effects of a tree held because their outcome is unknown (#1850), without the calls that ended since; none for another reason. */
export async function heldEffectsOf(
  at: CallsAt,
  { tenantId, rootExecutionId, hold }: HeldTree,
): Promise<readonly UnknownEffect[]> {
  if (hold.reason !== HoldReason.EffectOutcomeUnknown) return [];
  const kept = { trees: at.trees, tree: { tenantId, rootExecutionId } };
  const { effects } = await unknownEffectsOf(kept);
  const unknown = await stillUnknown(at, tenantId, effects);
  return Promise.all(unknown.map((effect) => shownWithAsks(kept, effect)));
}

/** Whether the tree is held for calls alone, and each of them ended. */
export async function areItsCallsSettled(at: CallsAt, tree: HeldTree): Promise<boolean> {
  if (tree.hold.reason !== HoldReason.EffectOutcomeUnknown) return false;
  const { effects } = await unknownEffectsOf({ trees: at.trees, tree });
  if (effects.length === 0 || !effects.every(isToSettle)) return false;
  return (await heldEffectsOf(at, tree)).length === 0;
}
