import type { ActorGuard } from "../core/actors/actor-guard.js";
import {
  ActorShape,
  namesActor,
  rewrittenActors,
  type ActorMap,
} from "../core/actors/actor-shapes.js";
import { erasedReferencesOf, withoutReferences } from "../core/actors/actor-references.js";

export type { ActorMap };
import type { StoredMailbox } from "./pause-mailboxes.js";
import type { PauseRecord } from "./pause-record.js";
import type { SequencedPause } from "./pause-scans.js";

/** The anonymisation of the in-memory pause book's rows (#1471): scanned, in memory nothing indexes them. */

/** The actor of a tenant an anonymisation is for. */
export interface ActorAt {
  readonly tenantId: string;
  readonly actorId: string;
}

/** The rows of a pause book. */
export interface PauseBookRows {
  readonly pauses: Map<string, SequencedPause>;
  readonly mailboxes: Map<string, StoredMailbox>;
}

/** The mailboxes of a pause without the references its write or its anonymisation took from it (`before` → `kept`); answers `kept`. */
export function dereferenced(
  mailboxes: Map<string, StoredMailbox>,
  before: PauseRecord,
  kept: PauseRecord,
): PauseRecord {
  const erased = erasedReferencesOf(before, kept);
  if (erased.size === 0) return kept;
  for (const [key, box] of mailboxes)
    if (box.tenantId === kept.tenantId && box.pauseId === kept.pauseId)
      mailboxes.set(key, { ...box, notices: withoutReferences(box.notices, erased) });
  return kept;
}

/** The tenant's pauses in `pauses` with `map` applied to their assignees, trails and answers; how many changed. */
function anonymisedPauses(
  { pauses, mailboxes }: PauseBookRows,
  at: ActorAt,
  map: ActorMap,
): number {
  const { tenantId, actorId } = at;
  let count = 0;
  for (const [key, stored] of pauses) {
    if (stored.pause.tenantId !== tenantId) continue;
    const pause = rewrittenActors(ActorShape.Pause, stored.pause, map) as PauseRecord;
    const next =
      pause.answer === undefined
        ? pause
        : {
            ...pause,
            answer: rewrittenActors(
              ActorShape.PauseAnswer,
              pause.answer,
              map,
            ) as typeof pause.answer,
          };
    if (JSON.stringify(next) === JSON.stringify(stored.pause)) continue;
    pauses.set(key, { ...stored, pause: next });
    dereferenced(mailboxes, stored.pause, next);
    // the rows that named the raw id, as the SQLite actor index counts them: an organisation-only pass counts none
    if (
      namesActor(ActorShape.Pause, stored.pause, actorId) ||
      namesActor(ActorShape.PauseAnswer, stored.pause.answer, actorId)
    )
      count += 1;
  }
  return count;
}

/** The tenant's mailboxes in `mailboxes` with `map` applied to their notices; how many changed. */
function anonymisedMailboxes(
  mailboxes: Map<string, StoredMailbox>,
  at: ActorAt,
  map: ActorMap,
): number {
  const { tenantId, actorId } = at;
  let count = 0;
  for (const [key, box] of mailboxes) {
    if (box.tenantId !== tenantId) continue;
    const notices = rewrittenActors(ActorShape.Notices, box.notices, map) as typeof box.notices;
    if (JSON.stringify(notices) === JSON.stringify(box.notices)) continue;
    mailboxes.set(key, { ...box, notices });
    if (namesActor(ActorShape.Notices, box.notices, actorId)) count += 1;
  }
  return count;
}

/** A mailbox as the rewrites of its tenant say it is kept: an anonymised actor never comes back under its id in its notices. */
export function guarded(guard: ActorGuard, box: StoredMailbox): StoredMailbox {
  return { ...box, notices: guard.value(box.tenantId, ActorShape.Notices, box.notices) };
}

/** The tenant's pauses and mailboxes with `map` applied to their actors; the rows changed, by kind. */
export function anonymised(
  rows: PauseBookRows,
  at: ActorAt,
  map: ActorMap,
): { pauses: number; mailboxes: number } {
  return {
    pauses: anonymisedPauses(rows, at, map),
    mailboxes: anonymisedMailboxes(rows.mailboxes, at, map),
  };
}

/** The mailboxes of one pause of a tenant. */
export const mailboxesOf = (
  mailboxes: ReadonlyMap<string, StoredMailbox>,
  tenantId: string,
  pauseId: string,
): readonly StoredMailbox[] =>
  [...mailboxes.values()].filter((box) => box.tenantId === tenantId && box.pauseId === pauseId);
