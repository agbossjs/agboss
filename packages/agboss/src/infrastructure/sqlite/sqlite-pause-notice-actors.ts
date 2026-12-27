import type { DatabaseSync } from "node:sqlite";
import type { anonymisingMap } from "../../core/actors/actor-guard.js";
import { ActorShape, actorIdsOf, rewrittenActors } from "../../core/actors/actor-shapes.js";
import { NOTICES_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import { erasedReferencesOf, withoutReferences } from "../../core/actors/actor-references.js";
import { withoutField } from "../../types/defined.js";
import type { PauseNotice } from "../pause-notices.js";
import type { StoredMailbox } from "../pause-mailboxes.js";

/** The actors of a pause's mailboxes on a SQLite file (#1471): the write guard on a mailbox, and the pause's index rows. */

/** The mailbox as the rewrites of its tenant say it is kept: an anonymised actor never comes back under its id in its notices. */
export function guardedMailbox(database: DatabaseSync, box: StoredMailbox): StoredMailbox {
  const { guard } = actorsOf(database);
  return { ...box, notices: guard.value(box.tenantId, ActorShape.Notices, box.notices) };
}

/**
 * The mailboxes of a pause without the references its write or its anonymisation took from it (`before` → `kept`), in the
 * caller's transaction. A row that does not read is left: its scan sets it aside.
 */
export function dereferenced(
  database: DatabaseSync,
  { tenantId, pauseId }: { readonly tenantId: string; readonly pauseId: string },
  before: object,
  kept: object,
): void {
  const erased = erasedReferencesOf(before, kept);
  if (erased.size === 0) return;
  const rows = database
    .prepare("SELECT recipient, notices FROM pause_notices WHERE tenant_id = ? AND pause_id = ?")
    .all(tenantId, pauseId);
  const update = database.prepare(
    "UPDATE pause_notices SET notices = ? WHERE tenant_id = ? AND pause_id = ? AND recipient = ?",
  );
  for (const { recipient, notices } of rows) {
    const held = noticesIn(notices);
    const left = withoutReferences(held, erased);
    if (left !== held) update.run(JSON.stringify(left), tenantId, pauseId, String(recipient));
  }
}

/**
 * A pause's text rewritten with the status and the answer its row keeps beside it — they say whether its reference stays —, and
 * its mailboxes without the references it lost.
 */
export function rewrittenPause(
  database: DatabaseSync,
  row: Record<string, unknown>,
  map: ReturnType<typeof anonymisingMap>,
): Record<string, unknown> {
  const pause = JSON.parse(String(row.pause)) as Record<string, unknown>;
  const answer: unknown = typeof row.answer === "string" ? JSON.parse(row.answer) : undefined;
  const read = { ...pause, status: row.status, answer };
  const next = rewrittenActors(ActorShape.Pause, read, map) as Record<string, unknown>;
  const kept = withoutField(withoutField(next, "status"), "answer");
  const at = { tenantId: String(row.tenant_id), pauseId: String(row.pause_id) };
  dereferenced(database, at, pause, kept);
  return kept;
}

/** The notices of a mailbox's text; none when it does not read. */
function noticesIn(text: unknown): readonly Pick<PauseNotice, "previousExternalRef">[] {
  try {
    const parsed = JSON.parse(String(text)) as unknown;
    // Stryker disable next-line ArrayDeclaration: equivalent: withoutReferences ignores elements without previousExternalRef and returns held unchanged
    return Array.isArray(parsed) ? (parsed as Pick<PauseNotice, "previousExternalRef">[]) : [];
  } catch {
    // Stryker disable next-line ArrayDeclaration: equivalent: withoutReferences ignores elements without previousExternalRef and returns held unchanged
    return [];
  }
}

/** The actors the notices of the pause's mailboxes name: one set of index rows for the pause. */
export function indexedNotices(database: DatabaseSync, tenantId: string, pauseId: string): void {
  const ids = database
    .prepare("SELECT notices FROM pause_notices WHERE tenant_id = ? AND pause_id = ?")
    .all(tenantId, pauseId)
    .flatMap((row) => {
      try {
        return actorIdsOf(ActorShape.Notices, JSON.parse(String(row.notices)) as unknown);
      } catch {
        // a row that does not read is set aside as dead by its scan; it names no actor the index could find
        return [];
      }
    });
  actorsOf(database).index(NOTICES_ACTORS, tenantId, [pauseId], ids);
}
