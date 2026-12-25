import { anonymisingMap } from "../core/actors/actor-guard.js";
import { ActorShape, actorIdsOf, rewrittenActors } from "../core/actors/actor-shapes.js";
import type { ActorKeyring } from "./actor-keys.js";
import type { ActorAnonymisation } from "./execution-erasure.js";
import type { ExecutionHistoryRecord } from "./execution-history.repository.js";
import type { InMemoryDatabase } from "./in-memory-database.js";

/** Replaces the actor in the kept pauses of the tenant's in-memory history (#1471): scanned, nothing indexes them. */
export function anonymised(
  database: InMemoryDatabase,
  request: ActorAnonymisation,
): Readonly<Record<string, number>> {
  const { tenantId, actorId, keyring, rewrite } = request;
  database.actors.record(tenantId, keyring.rewritesOf(tenantId, actorId, rewrite));
  const map = anonymisingMap(keyring, tenantId, { id: actorId, ...rewrite });
  let changed = 0;
  for (const [key, stored] of database.executionHistory) {
    const named = actorIdsOf(ActorShape.History, stored);
    // the pseudonym too: a record of an earlier request may still have an organisation or a reference to lose
    const isNamed = named.includes(actorId) || named.includes(rewrite.pseudonym);
    if (stored.tenantId !== tenantId || !isNamed) continue;
    const next = rewrittenActors(ActorShape.History, stored, map) as ExecutionHistoryRecord;
    database.executionHistory.set(key, next);
    // the rows that named the raw id, as the SQLite actor index counts them: an organisation-only pass counts none
    if (named.includes(actorId)) changed += 1;
  }
  return { execution_history: changed };
}

/** `bindActorKeyring` of the in-memory history: the key the guard on its writes works under. */
export const bound =
  (database: () => InMemoryDatabase) =>
  (keyring: ActorKeyring | undefined): void => {
    database().actors.keyring = keyring;
  };

/** A record as the rewrites of its tenant say it is kept: an anonymised actor never comes back under its id. */
export const guarded = (
  database: InMemoryDatabase,
  record: ExecutionHistoryRecord,
): ExecutionHistoryRecord =>
  database.actors.guard.value(record.tenantId, ActorShape.History, record);
