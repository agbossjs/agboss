import { assignmentFrom, assignmentOf, isForSomebody } from "../channels/pause-assignment.js";
import type { PauseAssignment } from "../channels/pause-contexts.js";
import { trailOf } from "../flow/runtime/pause-chain.js";
import type { PauseTarget } from "../flow/runtime/pause-channel.js";
import { assignedBy } from "../flow/runtime/pause-hooks.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { ReassignFacts } from "./pause-reassign-plan.js";

/**
 * Who a pause is for after a reassignment (#946, #1520): the request's list, the destination's `assign`, or whom it was for.
 * The organisation it was for stays with it wherever it moves, unless the list names one or the call says `anyOrg`: the same
 * user id in another workspace is another person, and a list that forgot to say so must not let them in.
 */

/** Whom the call or the destination names; `undefined`: neither names anybody anew. */
async function namedAfter(
  pause: PauseRecord,
  to: PauseTarget,
  { assignees }: ReassignFacts,
): Promise<PauseAssignment | undefined> {
  if (assignees !== undefined) return assignmentFrom(assignees);
  if (to.assign === undefined) return undefined;
  return assignedBy(to, {
    input: pause.input,
    toolCall: pause.toolCall,
    trail: trailOf(pause),
  });
}

/**
 * Whom a pause that stays with its target takes along when nobody is named anew. On another channel (`isChannelNamed`) their
 * ids are still the old one's to read, so the organisation that one serves goes with them (`orgOfChannel` throws when it is
 * not found).
 */
function takenAlong(
  pause: PauseRecord,
  isChannelNamed: boolean,
  orgOfChannel: () => string | undefined,
): PauseAssignment {
  const before = assignmentOf(pause);
  const isKnown = before.assigneeOrgId !== undefined || !isForSomebody(before) || !isChannelNamed;
  return isKnown ? before : assignmentOf({ ...before, assigneeOrgId: orgOfChannel() });
}

export async function assignmentAfter(
  pause: PauseRecord,
  to: PauseTarget,
  isSameTarget: boolean,
  ask: ReassignFacts,
  orgOfChannel: () => string | undefined,
): Promise<PauseAssignment> {
  const named = await namedAfter(pause, to, ask);
  const isAnyOrg = ask.anyOrg === true;
  const channelsOrg = isAnyOrg ? () => undefined : orgOfChannel;
  const after =
    named ?? (isSameTarget ? takenAlong(pause, ask.channel !== undefined, channelsOrg) : {});
  if (isAnyOrg) return assignmentOf({ ...after, assigneeOrgId: undefined });
  return assignmentOf({ ...after, assigneeOrgId: after.assigneeOrgId ?? pause.assigneeOrgId });
}
