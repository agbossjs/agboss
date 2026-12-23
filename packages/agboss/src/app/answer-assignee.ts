import type { PauseActor } from "../channels/pause-contexts.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { pauseKeyOf, pauseRespondentOf, type PauseRecord } from "../infrastructure/pause-record.js";
import { PauseRespondent } from "../pause/respondent.js";
import type { AnswerParts } from "./resume.js";

/**
 * Who may answer a pause that names assignees (#1520): only one of them, whichever channel the answer comes by — the
 * `actor.id` a channel verified is compared with `assignees` as it is. A target's `permitAnswer`, when it has one, alone
 * decides (it is told the assignees), so it may widen the rule or restrict it.
 */

/** Whether the pause's target has a `permitAnswer`; one that cannot be resolved refuses (it is unknown whether it has). */
function hasPermit(parts: Pick<AnswerParts, "permits">, pause: PauseRecord, key: string): boolean {
  try {
    return parts.permits?.(pause) !== undefined;
  } catch (cause) {
    throw new PauseError.PermissionDenied({
      message: `pause ${key}: its target cannot be resolved, the answer is refused`,
      cause,
    });
  }
}

/**
 * Throws `PauseError.PermissionDenied` for a person who is no assignee of the pause. Asked before the answer is read, so a
 * stranger's text reaches no model and learns nothing; the pause stays as it was. The assignees read are the ones the
 * record's compare-and-set checks, so a reassignment in between refuses the write.
 */
export function assertAssigned(
  parts: Pick<AnswerParts, "permits">,
  pause: PauseRecord,
  actor: PauseActor | undefined,
): void {
  const { assignees = [] } = pause;
  if (assignees.length === 0 || pauseRespondentOf(pause) === PauseRespondent.Owner) return;
  const key = pauseKeyOf(pause.tenantId, pause.pauseId);
  if (hasPermit(parts, pause, key)) return;
  if (actor !== undefined && assignees.includes(actor.id)) return;
  throw new PauseError.PermissionDenied({
    message: `pause ${key} is assigned to someone else: only an assignee may answer it`,
  });
}
