import { KEY_TEXT_RULE_TEXT, keyTextRuleOf } from "../core/key-text-rule.js";
import { invalidDto } from "../dto/errors.js";
import type { PauseActor } from "./pause-contexts.js";

/**
 * The groups a channel transport verified a person belongs to, kept beside the actor and not on it: no field of an answer, a
 * request's body or an application's options says it, so nobody claims a membership by naming one. Only `verifiedActor` of
 * `@agboss/core/channel-transport` writes here.
 */
const verified = new WeakMap<object, ReadonlySet<string>>();

function assertKeyText(value: unknown, path: string): void {
  const rule = typeof value === "string" ? keyTextRuleOf(value) : undefined;
  if (typeof value === "string" && rule === undefined) return;
  const why = rule === undefined ? "" : ` (${rule}): ${KEY_TEXT_RULE_TEXT[rule]}`;
  throw invalidDto({ dto: "VerifiedActor", issues: [{ path, reason: `is a key's text${why}` }] });
}

/**
 * The person a channel's system verified, with the groups it verified they belong to: pass it as the `actor` of
 * `app.enqueueResume` or of a poll's `ChannelOutcome`. `groups` names what the vendor said of this very answer — the chat its
 * message came from, the team its API lists the person in — never what the message or the pause claims; a lookup that failed
 * names none. A pause for `{ group }` takes the answer when one of them is its group.
 *
 * **For channel transport packages only.** The actor is frozen; a copy of it has no groups.
 */
export function verifiedActor(
  actor: PauseActor,
  membership: { readonly groups: readonly string[] },
): PauseActor {
  assertKeyText(actor.id, "actor.id");
  if (actor.orgId !== undefined) assertKeyText(actor.orgId, "actor.orgId");
  for (const group of membership.groups) assertKeyText(group, "groups");
  return withGroups(actor, new Set(membership.groups));
}

function withGroups({ id, orgId }: PauseActor, groups: ReadonlySet<string>): PauseActor {
  const made: PauseActor = Object.freeze(orgId === undefined ? { id } : { id, orgId });
  verified.set(made, groups);
  return made;
}

/** The checked copy of a polled actor, with the groups verified for the one it was made from (internal). */
export const copiedActor = (from: PauseActor): PauseActor => {
  const { id, orgId } = from;
  const groups = verified.get(from);
  if (groups !== undefined) return withGroups(from, groups);
  return orgId === undefined ? { id } : { id, orgId };
};

/** Whether a channel verified that the actor belongs to one of `groups`. */
export function isVerifiedIn(actor: PauseActor, groups: readonly string[]): boolean {
  const known = verified.get(actor);
  return known !== undefined && groups.some((group) => known.has(group));
}
