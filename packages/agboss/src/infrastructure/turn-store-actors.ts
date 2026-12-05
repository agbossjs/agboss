import { anonymisingMap } from "../core/actors/actor-guard.js";
import { ANSWERS_ACTORS, TRANSITIONS_ACTORS, actorsOf } from "../core/actors/sqlite-actors.js";
import type { TurnStore } from "../turns/index.js";
import type { ActorKeyring } from "./actor-keys.js";
import type { ActorAnonymisation } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { anonymisedOnSqlite } from "./sqlite/sqlite-actor-anonymise.js";
import { inImmediateTransaction } from "./sqlite/sqlite-attempt.js";

/** What an actor's anonymisation does to a Turn store's tables (#1471): the key bound, the answers and the status log rewritten. */

/** Tells the Turn store's database the key its write guard works under. */
export function boundTurnKeyring(
  store: Pick<TurnStore, "onDatabase">,
  keyring: ActorKeyring | undefined,
  memory?: InMemoryDatabase,
): void {
  store.onDatabase?.((db) => {
    actorsOf(db).keyring = keyring;
  });
  if (memory !== undefined) memory.actors.keyring = keyring;
}

/** The actor replaced in the pause answers and the status log of the Turn store's database; the rows by table. */
export async function anonymisedTurns(
  store: Pick<TurnStore, "onDatabase">,
  request: ActorAnonymisation,
  memory?: InMemoryDatabase,
): Promise<Readonly<Record<string, number>>> {
  const { onDatabase } = store;
  // a Turn store that tells neither its database nor an in-memory one cannot be proven free of the actor: fail closed
  if (onDatabase === undefined && memory === undefined)
    throw new Error("this Turn store cannot anonymise an actor");
  const answers =
    onDatabase === undefined
      ? {}
      : await onDatabase((db) =>
          anonymisedOnSqlite(
            {
              database: db,
              transaction: (work) => inImmediateTransaction(db, work),
              serve: (work) => Promise.resolve(work()),
            },
            [ANSWERS_ACTORS, TRANSITIONS_ACTORS],
            request,
          ),
        );
  return memory === undefined
    ? answers
    : { ...answers, thread_status_transitions: anonymisedMemoryLog(memory, request) };
}

/** The actor replaced in the in-memory thread status history of the tenant; how many rows changed. */
function anonymisedMemoryLog(database: InMemoryDatabase, request: ActorAnonymisation): number {
  const { tenantId, actorId, keyring, rewrite } = request;
  database.actors.record(tenantId, keyring.rewritesOf(tenantId, actorId, rewrite));
  const map = anonymisingMap(keyring, tenantId, { id: actorId, ...rewrite });
  let changed = 0;
  for (const [key, rows] of database.statusTransitions) {
    if (!key.startsWith(`${tenantId}\u0000`)) continue;
    rows.forEach((row, at) => {
      if (row.actor !== actorId) return;
      rows[at] = { ...row, actor: map.id(actorId) };
      changed += 1;
    });
  }
  return changed;
}
