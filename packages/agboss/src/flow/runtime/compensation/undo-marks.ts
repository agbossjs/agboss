import { makerOfAttempt } from "../../../infrastructure/attempt-owner.js";
import type { EffectKey, EffectKeyFields } from "../../../infrastructure/effect-key.js";
import {
  UndoMark,
  undoerOf,
  type UndoMarkAnswer,
  type UndoMarkRequest,
  visitOf,
} from "../../../infrastructure/effect-undo.js";
import type { FencedEffectRepository } from "../../../infrastructure/fenced-effect.repository.js";
import { issuedKey } from "../../../infrastructure/issued-keys.js";
import type { OutboundCallRepository } from "../../../infrastructure/outbound-call.repository.js";
import type { CompensationEntry } from "../../compensation.js";
import { rootFactsOf, type FrameLease, type FrameSpec } from "../../context/frame.js";
import { KeyedEffectKind, type KeyedEffect } from "../../context/keyed-effects.js";

/**
 * The mark an undo writes on the record of each effect of its step before it runs (#1621): from then on the effect is given to
 * nobody, and the store refuses the mark while another execution relies on it, or when another step of this one asked first.
 */

/** The two stores that keep effects under a business key. */
export interface EffectStores {
  readonly outboundCalls: Pick<OutboundCallRepository, "markUndoBegun" | "findByKey">;
  readonly fencedEffects: Pick<FencedEffectRepository, "markUndoBegun">;
}

/** Where the marks of one undo are written. */
export interface MarkSite {
  readonly stores: EffectStores;
  /** The undo's frame: its execution is the one that made the effects, its lease fences the marks. */
  readonly frame: FrameSpec;
  /** The entry the undo is for: the one its marks name. */
  readonly entry: Pick<CompensationEntry, "key">;
}

/** What became of one mark; of an effect another execution made anew, which one did, when that is known. */
export type Marked =
  | { readonly mark: UndoMark.Marked | UndoMark.Missing | UndoMark.Pending }
  | Extract<UndoMarkAnswer, { readonly mark: UndoMark.AlreadyBegun | UndoMark.ReliedOn }>
  | { readonly mark: UndoMark.OtherOwner; readonly executionId?: string | undefined };

const markedBy = (answer: UndoMarkAnswer): Marked =>
  answer.mark === UndoMark.AlreadyBegun || answer.mark === UndoMark.ReliedOn
    ? answer
    : { mark: answer.mark };

/** The key of the effect's record, under the lease and the step of the undo: an undo's, so a cancel never refuses it. */
function markKeyOf({ execution, step }: FrameSpec, lease: FrameLease, effect: KeyedEffect) {
  const { name, businessKey, previousBusinessKey, businessKeyHash, expiresAt } = effect;
  const { executionId, threadId, ownerId } = execution;
  const key: EffectKeyFields = {
    scopeKey: lease.scopeKey,
    tenantId: lease.tenantId,
    leaseExecutionId: lease.leaseExecutionId,
    token: lease.token ?? 0,
    ...(lease.holderInstanceId === undefined ? {} : { holderInstanceId: lease.holderInstanceId }),
    idempotencyKey: step.idempotencyKey,
    name,
    businessKey,
    ...(previousBusinessKey === undefined ? {} : { previousBusinessKey }),
    ...(businessKeyHash === undefined ? {} : { businessKeyHash }),
    withoutFingerprint: true,
    // the effect's own: the mark of the lease's scope lives no longer for it
    expiresAt: expiresAt === null ? null : new Date(expiresAt),
    origin: Object.freeze({ executionId, ...visitOf(step) }),
    rootExecutionId: rootFactsOf(execution).executionId,
    threadId,
    ...(ownerId === undefined ? {} : { ownerId }),
    isCompensation: true,
  };
  return issuedKey(key) as EffectKey;
}

/** How often the attempt is looked up again: each time a later attempt of the same execution. */
const MAX_LOOKS = 3;

/** The mark of a call. Another visit of the same execution may have sent it again: its attempt is then the one marked. */
async function markedCall(
  { stores, frame }: MarkSite,
  key: EffectKey,
  request: UndoMarkRequest,
): Promise<Marked> {
  const { executionId } = frame.execution;
  let { maker } = request;
  for (let look = 1; ; look += 1) {
    const answer = markedBy(await stores.outboundCalls.markUndoBegun(key, { ...request, maker }));
    if (answer.mark !== UndoMark.OtherOwner) return answer;
    const found = await stores.outboundCalls.findByKey(key);
    if (found === undefined) return { mark: UndoMark.Missing };
    const by = makerOfAttempt(found, executionId).executionId;
    if (by !== executionId) return { mark: UndoMark.OtherOwner, executionId: by };
    // moved on again and again: nobody can say whose it ends as
    if (look === MAX_LOOKS) return { mark: UndoMark.OtherOwner };
    maker = found.attemptOwner;
  }
}

/** Writes the mark of one effect; `undefined` where no lease is held (a unit runner): nothing is marked there. */
export async function markedFor(
  site: MarkSite,
  effect: KeyedEffect,
  how: Omit<UndoMarkRequest, "maker" | "by">,
): Promise<Marked | undefined> {
  const { lease } = site.frame.execution;
  if (lease === undefined) return undefined;
  const key = markKeyOf(site.frame, lease, effect);
  const request = { ...how, maker: effect.maker, by: undoerOf(site.entry.key) };
  return effect.kind === KeyedEffectKind.Call
    ? markedCall(site, key, request)
    : markedBy(await site.stores.fencedEffects.markUndoBegun(key, request));
}
