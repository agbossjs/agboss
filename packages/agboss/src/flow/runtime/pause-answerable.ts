import type { PauseAssignment } from "../../channels/pause-contexts.js";
import { PauseRespondent } from "../../pause/respondent.js";
import type { PauseChannel, PauseTarget } from "./pause-channel.js";
import { PauseHookError } from "./pause-hooks.js";

/** The organisation a channel serves; absent: it names none. */
type Verifies = PauseChannel["sender"]["verifies"];

function orgWhy(name: string, verifies: Verifies, orgId: string | undefined): string | undefined {
  if (orgId === undefined || verifies?.orgId === orgId) return undefined;
  if (verifies?.orgId !== undefined)
    return `its assignees are of another organisation than the one channel ${name} serves`;
  return verifies?.orgs === true
    ? undefined
    : `its assignees name an orgId, which channel ${name} does not verify: leave orgId out, or use a channel whose verifies.orgs is true`;
}

/**
 * Why nobody whom channel `name` asked can be told to be one of `assignment`: it names a group or an organisation the channel
 * does not verify. `undefined`: it verifies what the assignment needs.
 */
export function unverifiedWhy(
  name: string,
  verifies: Verifies,
  assignment: PauseAssignment,
): string | undefined {
  if (assignment.assigneeGroups !== undefined && verifies?.groups !== true)
    return `its assignees name a group, which channel ${name} does not verify: name persons, or give the target a permitAnswer`;
  return orgWhy(name, verifies, assignment.assigneeOrgId);
}

/**
 * Why nobody could ever answer a pause for `assignment` asked through `channel` (`unverifiedWhy`). `undefined`: somebody may, or
 * the rule is not the assignees' (the thread's owner answers, or the target's `permitAnswer` alone decides).
 */
export function unanswerableWhy(
  target: Pick<PauseTarget, "respondent" | "permitAnswer">,
  channel: Pick<PauseChannel, "name" | "sender"> | undefined,
  assignment: PauseAssignment,
): string | undefined {
  if (target.respondent === PauseRespondent.Owner || target.permitAnswer !== undefined)
    return undefined;
  if (channel === undefined) return undefined;
  return unverifiedWhy(channel.name, channel.sender.verifies, assignment);
}

/** Throws `PauseHookError` for a pause nobody could ever answer: its step fails at the ask, nothing is recorded or sent. */
export function assertAnswerable(
  target: PauseTarget,
  channel: PauseChannel | undefined,
  assignment: PauseAssignment,
): void {
  const why = unanswerableWhy(target, channel, assignment);
  if (why !== undefined) throw new PauseHookError(target.name, why);
}
