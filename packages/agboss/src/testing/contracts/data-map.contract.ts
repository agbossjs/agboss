import { describe, expect, it } from "vitest";
import type { Class } from "../../components/injection.js";
import { DataKind, dataMapOf, type DataMap } from "../../infrastructure/data-map.js";

/**
 * A backend with a catalog (SQLite, PostgreSQL): each table with its columns, as the backend reports them. Both the tables
 * and the columns are proved 1 to 1, an empty database included.
 */
export interface DataMapSchemaTarget {
  /** The store's name in the report: `"PostgreSQL"`. */
  readonly name: string;
  /** The store classes whose `static dataMap` is checked. */
  readonly stores: readonly Class[];
  readonly schema: () =>
    ReadonlyMap<string, readonly string[]> | Promise<ReadonlyMap<string, readonly string[]>>;
}

/**
 * A backend without a column catalog (MongoDB): the names of its collections, minus the backend's own and the ones of the
 * test. Only the collections are proved 1 to 1; the fields a document really holds are proved by `erasureContract` (its
 * "no undeclared collection or column" case) on documents the stores wrote.
 */
export interface DataMapCollectionsTarget {
  /** The store's name in the report: `"PostgreSQL"`. */
  readonly name: string;
  /** The store classes whose `static dataMap` is checked. */
  readonly stores: readonly Class[];
  readonly collections: () => readonly string[] | Promise<readonly string[]>;
}

/** What a store proves about its data map (#1470, ADR-0037): `{ schema }` or `{ collections }`. */
export type DataMapTarget = DataMapSchemaTarget | DataMapCollectionsTarget;

const mapOf = (store: Class): DataMap => {
  const found = dataMapOf(store);
  if (found === undefined) throw new Error(`${store.name} declares no valid data map`);
  return found;
};

/**
 * `dataMapContract({ name, stores, schema })` or `dataMapContract({ name, stores, collections })` (#1470): a store's data map is the truth about its
 * schema, 1 to 1 — every table of the backend is declared and every declared collection exists;
 * the columns of each are exactly the declared ones (a new column without a kind fails); each
 * declared key and actor column is a real column; a column holding an identity is an actor column.
 * Registered as `data map contract (<name>)`; the core's SQLite stores run it, so do the store
 * packages.
 */
export function dataMapContract(target: DataMapTarget): void {
  describe(`data map contract (${target.name})`, () => {
    const declared = (): Map<string, readonly string[]> =>
      new Map(
        target.stores
          .flatMap((store) => Object.entries(mapOf(store).collections))
          .map(([name, found]) => [name, Object.keys(found.columns).sort()]),
      );

    const tablesOf = async (): Promise<ReadonlySet<string>> =>
      "schema" in target
        ? new Set((await target.schema()).keys())
        : new Set(await target.collections());

    it("every table of the backend is declared, and every declared collection exists", async () => {
      const actual = await tablesOf();
      const map = declared();
      expect([...actual].filter((table) => !map.has(table))).toStrictEqual([]);
      expect([...map.keys()].filter((table) => !actual.has(table))).toStrictEqual([]);
    });

    if ("schema" in target) {
      const { schema } = target;
      it("the columns of each collection are the backend's: none missing, none extra", async () => {
        const actual = await schema();
        for (const [table, columns] of declared())
          expect(columns, table).toStrictEqual([...(actual.get(table) ?? [])].sort());
      });
    }

    it("each declared key and actor column is a column of its collection", () => {
      const missing: string[] = [];
      for (const store of target.stores)
        for (const [name, found] of Object.entries(mapOf(store).collections)) {
          const columns = Object.keys(found.columns);
          for (const [key, column] of Object.entries(found.keys))
            if (!columns.includes(column)) missing.push(`${name} key ${key}: ${column}`);
          for (const column of found.actorColumns ?? [])
            if (!columns.includes(column)) missing.push(`${name} actor: ${column}`);
        }
      expect(missing).toStrictEqual([]);
    });

    it("a column that holds an identity is where an actor is anonymised: an actor column", () => {
      const loose: string[] = [];
      for (const store of target.stores)
        for (const [name, found] of Object.entries(mapOf(store).collections))
          for (const [column, kind] of Object.entries(found.columns))
            if (kind === DataKind.Identity && !(found.actorColumns ?? []).includes(column))
              loose.push(`${name}.${column}`);
      expect(loose).toStrictEqual([]);
    });
  });
}
