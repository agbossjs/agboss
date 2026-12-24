import type { PauseActor } from "../channels/pause-contexts.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { pauseKeyOf, pauseRespondentOf, type PauseRecord } from "../infrastructure/pause-record.js";
import { PauseRespondent } from "../pause/respondent.js";
import { invalidDto } from "../dto/errors.js";
import type { AnswerParts } from "./resume.js";

/**
 * Who may answer a pause that names assignees (#1520): only one of them, whichever channel the answer comes by — the
 * `actor.id` a channel verified is compared with `assignees` as it is. A target's `permitAnswer`, when it has one, alone
 * decides (it is told the assignees), so it may widen the rule or restrict it.
 */

/** Who acts on a pause: the person, and whether the call overrides the assignee rule (`anyAssignee`). */
export interface ActingPerson {
  readonly actor?: PauseActor | undefined;
  readonly anyAssignee?: boolean | undefined;
}

/** `anyAssignee` of a call's options as given: `true`, or absent; `ValidationError.DtoInvalid` for what is no boolean. */
export function anyAssigneeOf(
  dto: string,
  call: { readonly anyAssignee?: unknown },
): { readonly anyAssignee?: true } {
  const { anyAssignee } = call;
  if (anyAssignee !== undefined && typeof anyAssignee !== "boolean")
    throw invalidDto({
      dto,
      issues: [{ path: "anyAssignee", reason: "anyAssignee is true or false" }],
    });
  return anyAssignee === true ? { anyAssignee } : {};
}

/** Whether only an assignee may act on the pause: a delegate's that names some. */
const isAssigned = ({ assignees = [], ...pause }: PauseRecord): boolean =>
  assignees.length > 0 && pauseRespondentOf(pause) !== PauseRespondent.Owner;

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
  by: ActingPerson,
): void {
  if (!isAssigned(pause)) return;
  const key = pauseKeyOf(pause.tenantId, pause.pauseId);
  const { actor } = by;
  if (actor === undefined)
    throw new PauseError.PermissionDenied({
      message: `pause ${key} is assigned: an answer that names nobody is refused`,
    });
  if (hasPermit(parts, pause, key) || by.anyAssignee === true) return;
  if (pause.assignees?.includes(actor.id) === true) return;
  throw new PauseError.PermissionDenied({
    message: `pause ${key} is assigned to someone else: only an assignee may answer it`,
  });
}

/**
 * The same rule for a reassignment and a timeout change (#1520): without it anyone could name themselves and then answer.
 * The act's own hook decides where the target has one (`hasHook`); a target that cannot be resolved is refused by that hook's
 * own check. `what` ends the message: "only an assignee may …".
 */
export function assertAssignedForAct(
  pause: PauseRecord,
  by: ActingPerson,
  hasHook: () => boolean,
  what: "reassign it" | "change its deadline",
): void {
  if (!isAssigned(pause) || by.anyAssignee === true) return;
  if (by.actor !== undefined && pause.assignees?.includes(by.actor.id) === true) return;
  let decides: boolean;
  try {
    decides = hasHook();
  } catch {
    return;
  }
  if (decides) return;
  throw new PauseError.PermissionDenied({
    message: `pause ${pauseKeyOf(pause.tenantId, pause.pauseId)} is assigned to someone else: only an assignee may ${what}`,
  });
}
