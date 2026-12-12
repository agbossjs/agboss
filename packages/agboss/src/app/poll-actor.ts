import { PauseError } from "../core/error-families/pause-errors.js";
import { KEY_TEXT_RULE_TEXT, keyTextRuleOf } from "../core/key-text-rule.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import {
  pauseKeyOf,
  pauseRespondentOf,
  PauseResolution,
  type PauseRecord,
} from "../infrastructure/pause-record.js";
import { PauseRespondent } from "../pause/respondent.js";

/**
 * Who a channel's `poll()` says answered (#1520): the `actor` of `ChannelOutcome.decided(…, { actor })` or
 * `.replied(…, { actor })`, checked before anything reads or writes it. Fail closed — an actor that is no
 * `{ id, orgId? }` of key texts (#589: the same rules as a thread id, so two ids that look the same are never two
 * people and an id is never a payload), or one on a pause its thread's owner answers, refuses the answer with
 * `PauseError.PermissionDenied`, naming the pause by its key and the rule, never the text; the pause stays pending.
 * What is kept is a new `{ id, orgId? }`: no other field of what the channel returned reaches a store.
 */

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Why `value` is no key text to keep as an actor's `field`; `undefined` when it is one. */
function keyProblemOf(value: unknown, field: string): string | undefined {
  if (typeof value !== "string") return `${field} must be a text`;
  const rule = keyTextRuleOf(value);
  return rule === undefined
    ? undefined
    : `${field} breaks a key's text rule: ${KEY_TEXT_RULE_TEXT[rule]}`;
}

/** Why the polled `actor` cannot be kept; `undefined` when it can. */
function actorProblemOf(actor: unknown): string | undefined {
  if (!isObject(actor)) return "actor must be { id, orgId? }";
  return (
    keyProblemOf(actor.id, "actor.id") ??
    (actor.orgId === undefined ? undefined : keyProblemOf(actor.orgId, "actor.orgId"))
  );
}

/** Whether only a channel's own person may answer `pause`: a delegate's pause (an owner's is answered by `ownerId`). */
function isDelegated(pause: PauseRecord): boolean {
  try {
    return pauseRespondentOf(pause) === PauseRespondent.Delegate;
  } catch {
    // a record that names no respondent: who may answer it is unknown, so nobody's answer is kept
    return false;
  }
}

/**
 * The actor a poll's outcome names, checked and copied: `undefined` when it names none (a CI run, a batch job).
 * Throws `PauseError.PermissionDenied` when it cannot be kept, or the pause is not one a channel's person answers.
 */
export function polledActorOf(pause: PauseRecord, outcome: object): PauseActor | undefined {
  const actor: unknown = Reflect.get(outcome, "actor");
  if (actor === undefined) return undefined;
  const key = pauseKeyOf(pause.tenantId, pause.pauseId);
  const problem = actorProblemOf(actor);
  if (problem !== undefined)
    throw new PauseError.PermissionDenied({
      message: `pause ${key}: the actor its channel's poll named is refused (${problem})`,
    });
  if (!isDelegated(pause))
    throw new PauseError.PermissionDenied({
      message: `pause ${key} is answered by the thread's owner (${pause.target}): a poll names no actor for it`,
    });
  const { id, orgId } = actor as { readonly id: string; readonly orgId?: string };
  return orgId === undefined ? { id } : { id, orgId };
}

/** Whether a poll's answer was refused (who answered, or what the reply said): told as `pause.poll-rejected`, the pause left pending. */
export const isPollRejection = (error: unknown): boolean =>
  error instanceof PauseError.PermissionDenied || error instanceof PauseError.UninterpretableReply;

/**
 * Whether a person gave the answer, so its target's `permitAnswer` is asked before anything is recorded (#1307c): a reply,
 * or a poll's answer that names who gave it (#1520). A channel's own decision (at once, at the deadline, or a poll that names
 * no one) is the application's.
 */
export const isPersonsAnswer = (source: PauseResolution, actor: PauseActor | undefined): boolean =>
  source === PauseResolution.Replied ||
  (source === PauseResolution.DecidedOnPoll && actor !== undefined);
