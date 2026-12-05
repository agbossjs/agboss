import type { DatabaseSync } from "node:sqlite";
import { ActorShape, actorIdsOf } from "../../core/actors/actor-shapes.js";
import { NOTICES_ACTORS, actorsOf } from "../../core/actors/sqlite-actors.js";
import type { StoredMailbox } from "../pause-mailboxes.js";

/** The actors of a pause's mailboxes on a SQLite file (#1471): the write guard on a mailbox, and the pause's index rows. */

/** The mailbox as the rewrites of its tenant say it is kept: an anonymised actor never comes back under its id in its notices. */
export function guardedMailbox(database: DatabaseSync, box: StoredMailbox): StoredMailbox {
  const { guard } = actorsOf(database);
  return { ...box, notices: guard.value(box.tenantId, ActorShape.Notices, box.notices) };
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
