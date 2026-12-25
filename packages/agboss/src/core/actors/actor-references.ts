import { withoutField } from "../../types/defined.js";
import type { ActorMap } from "./actor-shapes.js";

/**
 * The references a channel gave a pause (`externalRef`) once an actor of it is erased (#1471, ADR-0037). Such a reference may name
 * the person the pause was asked of (a private chat's is `<chat id>:<message id>`), and the core cannot tell what it means:
 * every reference of a closed pause goes when an erased actor answered it or was ever assigned to it. An open pause keeps the
 * one it is answered by until it closes, and loses those of the pauses it replaced that were the erased actor's. The rule is
 * a pure one over the stored value, applied by an anonymisation and by every later write of the value alike.
 */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const listOf = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];

/** Whether an id is an erased actor's: the raw one, or the pseudonym that replaced it. */
type IsErased = ActorMap["isErased"];

const namesIn = (ids: unknown, isErased: IsErased): boolean =>
  listOf(ids).some((id) => typeof id === "string" && isErased(id));

const isErasedActor = (actor: unknown, isErased: IsErased): boolean =>
  isObject(actor) && typeof actor.id === "string" && isErased(actor.id);

const withoutReference = (value: unknown): unknown =>
  isObject(value) ? withoutField(value, "externalRef") : value;

/** The entries of the chain of custody that had an erased actor among their assignees. */
const erasedEntriesOf = (pause: Json, isErased: IsErased): readonly Json[] =>
  listOf(pause.trail)
    .filter(isObject)
    .filter((entry) => namesIn(entry.assignees, isErased));

/** Whether an erased actor was ever assigned to the pause. */
const wasAssigned = (pause: Json, isErased: IsErased): boolean =>
  namesIn(pause.assignees, isErased) || erasedEntriesOf(pause, isErased).length > 0;

const withTrail = (pause: Json, entryOf: (entry: unknown) => unknown): Json =>
  Array.isArray(pause.trail) ? { ...pause, trail: listOf(pause.trail).map(entryOf) } : pause;

const withoutAny = (pause: Json): unknown => withoutReference(withTrail(pause, withoutReference));

/** An open pause: the references of the pauses it replaced that were an erased actor's go, its own stays. */
function openPause(pause: Json, isErased: IsErased): Json {
  const gone = new Set(erasedEntriesOf(pause, isErased).map((entry) => entry.externalRef));
  gone.delete(pause.externalRef);
  return withTrail(pause, (entry) =>
    isObject(entry) && gone.has(entry.externalRef) ? withoutReference(entry) : entry,
  );
}

/**
 * A pause (`PauseRecord`, its `status` and `answer` with it) as an erasure leaves its references. One with no `status` is taken
 * for an open one: a store that keeps the status beside the pause's text gives both.
 */
export function pauseReferences(value: unknown, isErased: IsErased): unknown {
  if (!isObject(value)) return value;
  if (value.status === undefined || value.status === "pending") return openPause(value, isErased);
  const answeredBy = isObject(value.answer) ? value.answer.actor : undefined;
  return isErasedActor(answeredBy, isErased) || wasAssigned(value, isErased)
    ? withoutAny(value)
    : value;
}

/** A resolved pause's record (`PauseAnswerRecord`): closed, whoever closed it. */
export function answerReferences(value: unknown, isErased: IsErased): unknown {
  if (!isObject(value)) return value;
  return isErasedActor(value.actor, isErased) || wasAssigned(value, isErased)
    ? withoutAny(value)
    : value;
}

/** A pause in the copy a waiting run keeps: nothing is answered by the copy's reference, so it goes with the actor. */
export const waitingReferences = (value: unknown, isErased: IsErased): unknown =>
  isObject(value) && wasAssigned(value, isErased) ? withoutAny(value) : value;

/** A queued notice: the reference of what the pause was before, when an erased actor had it then. */
export const noticeReferences = (value: unknown, isErased: IsErased): unknown =>
  isObject(value) &&
  value.previousExternalRef !== undefined &&
  namesIn(value.previousAssignees, isErased)
    ? withoutField(value, "previousExternalRef")
    : value;

/** The references a pause and its trail hold. */
const referencesOf = (pause: object): readonly unknown[] => {
  const { externalRef, trail } = pause as Json;
  return [
    externalRef,
    ...listOf(trail).map((entry) => isObject(entry) && entry.externalRef),
  ].filter((one) => typeof one === "string");
};

/**
 * The references `kept` lost against `before`: what the pause's queued notices lose too (`withoutReferences`), in the same
 * transaction — a notice does not say who answered the pause, nor that it closed.
 */
export function erasedReferencesOf(before: object, kept: object): ReadonlySet<unknown> {
  const left = new Set(referencesOf(kept));
  return new Set(referencesOf(before).filter((one) => !left.has(one)));
}

/** The notices of a mailbox without the references `erased`; the same list when it holds none of them. */
export function withoutReferences<TNotice extends { readonly previousExternalRef?: string }>(
  notices: readonly TNotice[],
  erased: ReadonlySet<unknown>,
): readonly TNotice[] {
  const isErased = (notice: TNotice): boolean =>
    notice.previousExternalRef !== undefined && erased.has(notice.previousExternalRef);
  if (!notices.some(isErased)) return notices;
  return notices.map((notice) =>
    isErased(notice) ? withoutField(notice, "previousExternalRef") : notice,
  );
}
