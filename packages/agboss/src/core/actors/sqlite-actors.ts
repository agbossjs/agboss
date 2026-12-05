import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  ActorGuard,
  type ActorGuardKeys,
  type RewriteBook,
  type RewriteRow,
} from "./actor-guard.js";
import { ACTOR_INDEX_TABLE, ACTOR_REWRITES_TABLE, type ActorTable } from "./actor-tables.js";

export * from "./actor-tables.js";

type KeyValue = string | number;

/** A key's values as statement parameters: an integer is a BigInt, so `json_array` writes `5`, never `5.0`. */
const bound = (key: readonly KeyValue[]): SQLInputValue[] =>
  key.map((value) => (typeof value === "number" ? BigInt(value) : value));

const jsonArrayOf = (count: number): string =>
  `json_array(${Array.from({ length: count }, () => "?").join(", ")})`;

/** The rewrite table of a SQLite file, as the write guard reads it. */
class SqliteRewrites implements RewriteBook {
  constructor(private readonly database: DatabaseSync) {}

  hasAny(tenantId: string): boolean {
    return (
      this.database
        .prepare(`SELECT 1 AS found FROM ${ACTOR_REWRITES_TABLE} WHERE tenant_id = ? LIMIT 1`)
        .get(tenantId) !== undefined
    );
  }

  hasUnreadable(tenantId: string, keyChecks: readonly string[]): boolean {
    return (
      this.database
        .prepare(
          `SELECT 1 AS found FROM ${ACTOR_REWRITES_TABLE} r WHERE r.tenant_id = ? AND NOT EXISTS
             (SELECT 1 FROM json_each(r.key_checks) WHERE value IN (${keyChecks.map(() => "?").join(", ")})) LIMIT 1`,
        )
        .get(tenantId, ...keyChecks) !== undefined
    );
  }

  rewriteOf(tenantId: string, lookupHashes: readonly string[]): RewriteRow | undefined {
    const rows = this.database
      .prepare(
        `SELECT lookup_hash, pseudonym, anonymise_org_id AS org FROM ${ACTOR_REWRITES_TABLE}
         WHERE tenant_id = ? AND lookup_hash IN (${lookupHashes.map(() => "?").join(", ")})`,
      )
      .all(tenantId, ...lookupHashes);
    // the first hash's row first: the current key's, then the previous one's
    const row = lookupHashes
      .map((hash) => rows.find((one) => one.lookup_hash === hash))
      .find((one) => one !== undefined);
    return row === undefined
      ? undefined
      : { pseudonym: String(row.pseudonym), anonymiseOrgId: row.org === 1 };
  }
}

/** The actor machinery of one database: the key it works under, the write guard, the index. */
export class SqliteActors {
  keyring: ActorGuardKeys | undefined;
  readonly guard: ActorGuard;
  readonly rewrites: RewriteBook;

  constructor(private readonly database: DatabaseSync) {
    this.rewrites = new SqliteRewrites(database);
    this.guard = new ActorGuard(this.rewrites, () => this.keyring);
  }

  /** The index rows of one row of a table: exactly the ids given (what it named before is dropped). */
  index(
    table: ActorTable,
    tenantId: string,
    key: readonly KeyValue[],
    ids: readonly string[],
  ): void {
    const ref = jsonArrayOf(key.length);
    this.database
      .prepare(
        `DELETE FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = ? AND store = ? AND ref = ${ref}`,
      )
      .run(tenantId, table.store, ...bound(key));
    const insert = this.database.prepare(
      `INSERT OR IGNORE INTO ${ACTOR_INDEX_TABLE} (tenant_id, actor_id, store, ref) VALUES (?, ?, ?, ${ref})`,
    );
    for (const id of new Set(ids)) insert.run(tenantId, id, table.store, ...bound(key));
  }

  /** The refs (key values) the index holds for an actor in one table, at most `limit`. */
  refsOf(
    table: ActorTable,
    tenantId: string,
    actorId: string,
    page: { readonly limit: number; readonly offset?: number },
  ): KeyValue[][] {
    return this.database
      .prepare(
        `SELECT ref FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = ? AND actor_id = ? AND store = ? ORDER BY ref LIMIT ? OFFSET ?`,
      )
      .all(tenantId, actorId, table.store, page.limit, page.offset ?? 0)
      .map((row) => JSON.parse(String(row.ref)) as KeyValue[]);
  }

  /** Whether the index holds any row of the actor (a count for the report and the tests). */
  indexedCount(tenantId: string, actorId: string): number {
    return this.database
      .prepare(
        `SELECT COUNT(*) AS n FROM ${ACTOR_INDEX_TABLE} WHERE tenant_id = ? AND actor_id = ?`,
      )
      .all(tenantId, actorId)
      .reduce((sum, row) => sum + Number(row.n), 0);
  }
}

const actorsByDatabase = new WeakMap<object, SqliteActors>();

/** The actor machinery of `database` (one per connection: the stores of a file share it). */
export function actorsOf(database: DatabaseSync): SqliteActors {
  let actors = actorsByDatabase.get(database);
  if (actors === undefined) {
    actors = new SqliteActors(database);
    actorsByDatabase.set(database, actors);
  }
  return actors;
}
