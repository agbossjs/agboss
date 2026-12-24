import type { ActorKeyring } from "../actor-keys.js";
import type {
  ActorAnonymisation,
  ActorOpenPause,
  ActorKeyBound,
  AnonymisableStore,
  ActorPauseSource,
} from "../execution-erasure.js";
import {
  HISTORY_ACTORS,
  NOTICES_ACTORS,
  OUTBOUND_CALLS_ACTORS,
  PAUSED_RUNS_ACTORS,
  PAUSES_ACTORS,
  actorsOf,
} from "../../core/actors/sqlite-actors.js";
import {
  anonymisedOnSqlite,
  openPausesAssignedTo,
  type ActorConnection,
} from "./sqlite-actor-anonymise.js";
import type { SqliteConnection } from "./sqlite-connection.js";

/** The actor operations of the SQLite stores that name actors (#1471), over their connection: bound once, as members of each store. */

type Connection = () => SqliteConnection & ActorConnection;

/** `bindActorKeyring` of a store on `connection`: the key its write guard works under. */
export const bindingKeyring =
  (connection: Connection): ActorKeyBound["bindActorKeyring"] =>
  (keyring: ActorKeyring | undefined) => {
    actorsOf(connection().database).keyring = keyring;
  };

/** `openPausesOf`: the open pauses assigned to the actor, by the assignee index. */
export const openingPauses =
  (connection: Connection): ActorPauseSource["openPausesOf"] =>
  (tenantId, actorId): Promise<readonly ActorOpenPause[]> =>
    connection().serve(() => openPausesAssignedTo(connection().database, tenantId, actorId));

/** `anonymiseActor` of the pause store: its pauses, their mailboxes and the paused runs. */
export const anonymisingPauses =
  (connection: Connection): AnonymisableStore["anonymiseActor"] =>
  (request: ActorAnonymisation) =>
    anonymisedOnSqlite(connection(), [PAUSES_ACTORS, NOTICES_ACTORS, PAUSED_RUNS_ACTORS], request);

/** `anonymiseActor` of the history store: the kept pauses of the records. */
export const anonymisingHistory =
  (connection: Connection): AnonymisableStore["anonymiseActor"] =>
  (request: ActorAnonymisation) =>
    anonymisedOnSqlite(connection(), [HISTORY_ACTORS], request);

/** `anonymiseActor` of the outbound calls: the operators who settled one. */
export const anonymisingCalls =
  (connection: Connection): AnonymisableStore["anonymiseActor"] =>
  (request: ActorAnonymisation) =>
    anonymisedOnSqlite(connection(), [OUTBOUND_CALLS_ACTORS], request);
