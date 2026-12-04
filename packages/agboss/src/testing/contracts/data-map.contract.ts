import { describe, expect, it } from "vitest";
import type { Class } from "../../components/injection.js";
import { DataKind, dataMapOf, type DataMap } from "../../infrastructure/data-map.js";

/** What a store proves about its data map (#1470, ADR-0037). */
export interface DataMapTarget {
  /** The store's name in the report: `"PostgreSQL"`. */
  readonly name: string;
  /** The store classes whose `static dataMap` is checked. */
  readonly stores: readonly Class[];
  /** The real schema: each table (collection) with its columns, as the backend reports them. */
  readonly schema: () =>
    ReadonlyMap<string, readonly string[]> | Promise<ReadonlyMap<string, readonly string[]>>;
}

const mapOf = (store: Class): DataMap => {
  const found = dataMapOf(store);
  if (found === undefined) throw new Error(`${store.name} declares no valid data map`);
  return found;
};

/**
 * `dataMapContract({ name, stores, schema })` (#1470): a store's data map is the truth about its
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

    it("every table of the backend is declared, and every declared collection exists", async () => {
      const actual = await target.schema();
      const map = declared();
      expect([...actual.keys()].filter((table) => !map.has(table))).toStrictEqual([]);
      expect([...map.keys()].filter((table) => !actual.has(table))).toStrictEqual([]);
    });

    it("the columns of each collection are the backend's: none missing, none extra", async () => {
      const actual = await target.schema();
      for (const [table, columns] of declared())
        expect(columns, table).toStrictEqual([...(actual.get(table) ?? [])].sort());
    });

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
