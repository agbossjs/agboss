import {
  answerReferences,
  noticeReferences,
  pauseReferences,
  waitingReferences,
} from "./actor-references.js";

/**
 * Where an actor's identity sits in what the actor-bearing stores keep (#1471, ADR-0037, #1453 decision 118):
 * one walker per stored shape, over the value a store parsed from its JSON. The same walk finds the ids a row
 * names (what the row is indexed by) and rewrites them (an anonymisation, and the guard on a write). It reads only
 * the fields below — the ids of `actor` and `assignees` — and never a payload: a decision, a tool's arguments or a
 * reason that happens to equal an id stays as it is. The references a channel gave an erased actor's pauses go in the same walk
 * (`actor-references.ts`).
 */

/** A stored value's shape: which of its fields name an actor. */
export enum ActorShape {
  /**
   * A pause's JSON (`PauseRecord`): `assignees`, `trail[].actor`, `trail[].assignees`. Its answer is a shape of its own, but the
   * value has the pause's `status` and `answer` when it is rewritten: they say whether its reference stays.
   */
  Pause = "pause",
  /** A pause's answer (`PauseAnswer`): `actor`. */
  PauseAnswer = "pause-answer",
  /** A resolved pause's record (`PauseAnswerRecord`): `actor`, `assignees`, `trail[]`. */
  AnswerRecord = "answer-record",
  /** A paused run (`PausedRun`): `pending[].assignees`, `pending[].trail[]`. */
  PausedRun = "paused-run",
  /** A mailbox's notices: `actor`, `assignees`, `previousAssignees`. */
  Notices = "notices",
  /** An execution's history record: `pauses[]` and `children[].pauses[]`, each an answer record; `steers[].actor` (#1529); `outboundCalls[].settlement.actor` (#1843). */
  History = "history",
  /** A thread's status transition: its `actor` is one id, not an object. */
  Transition = "transition",
  /** An outbound call's record: the operator who settled it, `settlement.actor` (#1843). */
  OutboundCall = "outbound-call",
}

/** What a walk does with an identity: the replacement of an actor's id and of its organisation. */
export interface ActorMap {
  readonly id: (id: string) => string;
  /** The organisation of an actor whose id is `actorId`, replaced or kept. */
  readonly org: (orgId: string, actorId: string) => string;
  /** Whether the id is an erased actor's — the raw one or its pseudonym: the references of its closed pauses go (`externalRef`). */
  readonly isErased: (id: string) => boolean;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A `PauseActor` `{ id, orgId? }` with its id (and organisation) mapped; anything else is left as it is. */
function actorOf(value: unknown, map: ActorMap): unknown {
  if (!isObject(value) || typeof value.id !== "string") return value;
  const id = map.id(value.id);
  const org = value.orgId;
  return {
    ...value,
    id,
    ...(typeof org === "string" ? { orgId: map.org(org, value.id) } : {}),
  };
}

const idsOf = (value: unknown, map: ActorMap): unknown =>
  Array.isArray(value)
    ? (value as unknown[]).map((id) => (typeof id === "string" ? map.id(id) : id))
    : value;

/** `fields` of `value` mapped by their own walker: the others untouched. */
function walked(
  value: unknown,
  fields: Readonly<Record<string, (v: unknown) => unknown>>,
): unknown {
  if (!isObject(value)) return value;
  const next: Json = { ...value };
  for (const [name, walk] of Object.entries(fields))
    if (value[name] !== undefined) next[name] = walk(value[name]);
  return next;
}

const each = (walk: (v: unknown) => unknown) => (value: unknown) =>
  Array.isArray(value) ? (value as unknown[]).map(walk) : value;

/** The walkers of one shape, over the map. */
function walkersOf(shape: ActorShape, map: ActorMap): (value: unknown) => unknown {
  const actor = (value: unknown): unknown => actorOf(value, map);
  const ids = (value: unknown): unknown => idsOf(value, map);
  const trail = each((entry) => walked(entry, { actor, assignees: ids }));
  const { isErased } = map;
  const pause = { assignees: ids, trail };
  const answerRecord = (value: unknown): unknown =>
    walked(answerReferences(value, isErased), { ...pause, actor });
  const call = (value: unknown): unknown =>
    walked(value, { settlement: (settlement) => walked(settlement, { actor }) });
  switch (shape) {
    case ActorShape.Pause:
      return (value) => walked(pauseReferences(value, isErased), pause);
    case ActorShape.PauseAnswer:
      return (value) => walked(value, { actor });
    case ActorShape.AnswerRecord:
      return answerRecord;
    case ActorShape.PausedRun:
      return (value) =>
        walked(value, {
          pending: each((one) => walked(waitingReferences(one, isErased), pause)),
        });
    case ActorShape.Notices:
      return each((notice) =>
        walked(noticeReferences(notice, isErased), {
          actor,
          assignees: ids,
          previousAssignees: ids,
        }),
      );
    case ActorShape.Transition:
      return (value) => (typeof value === "string" ? map.id(value) : value);
    case ActorShape.OutboundCall:
      return call;
    case ActorShape.History: {
      // a child's own children carry pauses too, at every depth
      const steers = each((entry) => walked(entry, { actor }));
      const node = (value: unknown): unknown =>
        walked(value, {
          pauses: each(answerRecord),
          steers,
          outboundCalls: each(call),
          children: each(node),
        });
      return node;
    }
  }
}

/** The value with every actor identity of its shape mapped; a value that names none is returned as it is. */
export function rewrittenActors(shape: ActorShape, value: unknown, map: ActorMap): unknown {
  return walkersOf(shape, map)(value);
}

/** The distinct actor ids a value of the shape names, in the order met. */
/** Whether `value` of a stored shape names the actor `actorId` (what the SQLite actor index answers by the id). */
export const namesActor = (shape: ActorShape, value: unknown, actorId: string): boolean =>
  actorIdsOf(shape, value).includes(actorId);

/** The actor ids a value of `shape` names: what its row is indexed by. */
export function actorIdsOf(shape: ActorShape, value: unknown): readonly string[] {
  const found = new Set<string>();
  rewrittenActors(shape, value, {
    id: (id) => {
      found.add(id);
      return id;
    },
    // Stryker disable next-line ArrowFunction: equivalent: the walk's rewritten value is dropped, only the ids it meets are kept
    org: (org) => org,
    // Stryker disable next-line ArrowFunction,BooleanLiteral: equivalent: the walk's rewritten value is dropped and reference stripping never alters actor id fields
    isErased: () => false,
  });
  return [...found];
}
