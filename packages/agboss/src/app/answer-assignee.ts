import type { ChannelVerifies } from "../channels/channel-handler.js";
import { unverifiedWhy } from "../flow/runtime/pause-answerable.js";
import { isForSomebody } from "../channels/pause-assignment.js";
import { isVerifiedIn } from "../channels/verified-actor.js";
import type { PauseActor } from "../channels/pause-contexts.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { pauseKeyOf, pauseRespondentOf, type PauseRecord } from "../infrastructure/pause-record.js";
import { PauseRespondent } from "../pause/respondent.js";
import { invalidDto } from "../dto/errors.js";
import { OtherBuildError } from "./answer-verdict.js";
import type { AnswerParts } from "./resume.js";

/**
 * Who may answer a pause that names assignees (#1520): only one of them, whichever channel the answer comes by — the
 * `actor.id` a channel verified is compared with `assignees` as it is, and a group takes whom its channel verified in it. A target's `permitAnswer`, when it has one, alone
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

const isDelegates = (pause: PauseRecord): boolean =>
  pauseRespondentOf(pause) !== PauseRespondent.Owner;

/** Whether only an assignee may act on the pause: a delegate's that names a person, a group or an organisation. */
const isAssigned = (pause: PauseRecord): boolean =>
  (isForSomebody(pause) || pause.assigneeOrgId !== undefined) && isDelegates(pause);

/**
 * Whether the pause is for this actor: of the organisation it names, when it names one, and either the person themselves or
 * someone a channel verified as a member of one of its groups (`verifiedActor`). An id alone never makes a member. One that
 * names an organisation only is for everybody of it.
 */
function isAssignee(pause: PauseRecord, actor: PauseActor): boolean {
  if (pause.assigneeOrgId !== undefined && actor.orgId !== pause.assigneeOrgId) return false;
  return (
    !isForSomebody(pause) ||
    pause.assignees?.includes(actor.id) === true ||
    // Stryker disable next-line ArrayDeclaration: equivalent: no verified actor belongs to a group matching Stryker's sentinel
    isVerifiedIn(actor, pause.assigneeGroups ?? [])
  );
}

const denied = (pause: PauseRecord, why: string, cause?: unknown): PauseError.PermissionDenied =>
  new PauseError.PermissionDenied({
    message: `pause ${pauseKeyOf(pause.tenantId, pause.pauseId)}${why}`,
    ...(cause === undefined ? {} : { cause }),
  });

/** What the pause's channel verifies; one this build does not have refuses: what it would have verified is unknown. */
function verifiedBy(verifies: AnswerParts["verifies"], pause: PauseRecord): ChannelVerifies {
  try {
    return verifies(pause);
  } catch (cause) {
    throw denied(
      pause,
      `: its target ${pause.target} or channel ${pause.channel ?? "(none recorded)"} is not in this build (renamed, removed, or another build's), so who may act on it is unknown and the call is refused; the pause stays open: use the build that has it, or reassign it to a channel this one has with anyAssignee`,
      cause,
    );
  }
}

/**
 * What the pause's channel verifies, for a person who acts on a delegate's pause; `undefined`: nobody's rule to check (the
 * thread's owner answers, or the call says `anyAssignee`). Throws for a person of another organisation than the one the channel
 * serves (`ChannelHandler.verifies.orgId`), and for one who names none: the same id in another workspace is another person. It
 * holds for a pause that names no assignees too.
 */
function throughChannel(
  verifies: AnswerParts["verifies"],
  pause: PauseRecord,
  { actor, anyAssignee }: ActingPerson,
): ChannelVerifies | undefined {
  if (anyAssignee === true || !isDelegates(pause)) return undefined;
  const found = verifiedBy(verifies, pause);
  if (actor === undefined || found.orgId === undefined || actor.orgId === found.orgId) return found;
  throw denied(pause, ": its channel serves another organisation than the actor's");
}

/** Whether the pause's target has a `permitAnswer`; one that cannot be resolved refuses (it is unknown whether it has). */
function hasPermit(parts: Pick<AnswerParts, "permits">, pause: PauseRecord): boolean {
  try {
    return parts.permits(pause) !== undefined;
  } catch (cause) {
    throw denied(pause, ": its target cannot be resolved, the answer is refused", cause);
  }
}

/** Throws unless the actor is an assignee, by what the pause's channel verifies now (a group or an orgId it no longer does proves nothing). */
function assertIsAssignee(
  found: ChannelVerifies | undefined,
  pause: PauseRecord,
  actor: PauseActor,
  what: string,
): void {
  const why = unverifiedWhy(pause.channel ?? "", found, pause);
  // whether they are one of them is unknown here: a build whose channel verifies it may say so
  if (why !== undefined) throw denied(pause, `: ${why}`, new OtherBuildError(why));
  if (!isAssignee(pause, actor))
    throw denied(pause, ` is assigned to someone else: only an assignee may ${what}`);
}

/**
 * Throws `PauseError.PermissionDenied` for a person who is no assignee of the pause. Asked before the answer is read, so a
 * stranger's text reaches no model and learns nothing; the pause stays as it was. The assignees read are the ones the
 * record's compare-and-set checks, so a reassignment in between refuses the write.
 */
export function assertAssigned(
  parts: Pick<AnswerParts, "permits" | "verifies">,
  pause: PauseRecord,
  by: ActingPerson,
): void {
  const found = throughChannel(parts.verifies, pause, by);
  if (!isAssigned(pause)) return;
  const { actor } = by;
  if (actor === undefined)
    throw denied(pause, " is assigned: an answer that names nobody is refused");
  if (hasPermit(parts, pause) || by.anyAssignee === true) return;
  assertIsAssignee(found, pause, actor, "answer it");
}

/**
 * The same rule for a reassignment and a timeout change (#1520): without it anyone could name themselves and then answer.
 * The act's own hook decides where the target has one (`hasHook`). `what` ends the message: "only an assignee may …".
 */
export function assertAssignedForAct(
  target: { readonly hasHook: () => boolean; readonly verifies: AnswerParts["verifies"] },
  pause: PauseRecord,
  by: ActingPerson,
  what: "reassign it" | "change its deadline",
): void {
  const found = throughChannel(target.verifies, pause, by);
  // the lookup above found the target, so asking for its hook finds it too
  if (!isAssigned(pause) || by.anyAssignee === true || target.hasHook()) return;
  if (by.actor === undefined)
    throw denied(pause, ` is assigned to someone else: only an assignee may ${what}`);
  assertIsAssignee(found, pause, by.actor, what);
}
