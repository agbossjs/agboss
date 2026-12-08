/**
 * #1472 AC1 / AC2: a store broken on purpose fails the erasure contract, and the failure names it. One that skips a table, one
 * that erases a neighbour's rows with its own, one that forgets to anonymise, one that never stores a field the plan planted.
 */
import { describe, expect, it } from "vitest";
import {
  erasureCases,
  UNPLANTABLE,
  unplantableOf,
} from "../../../src/testing/contracts/erasure-cases.js";
import type {
  ErasureStores,
  ErasureContractTarget,
  RawRow,
} from "../../../src/testing/contracts/erasure-data.js";
import type { StoreErasure } from "../../../src/infrastructure/execution-erasure.js";
import { ErasureKind, isErasable } from "../../../src/infrastructure/execution-erasure.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";

/** `store` with its member `name` replaced. */
function overriding<T extends object>(store: T, name: string, replacement: unknown): T {
  return new Proxy(store, {
    get: (target, key) => {
      if (key === name) return replacement;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" && key !== "constructor"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** The SQLite target with `change` applied to the stores of each world. */
const broken = (change: (stores: ErasureStores) => ErasureStores): ErasureContractTarget => {
  const real = sqliteErasureTarget();
  return {
    ...real,
    name: "broken SQLite",
    world: async (context) => {
      const world = await real.world(context);
      return { ...world, stores: change(world.stores) };
    },
  };
};

/** The SQLite target whose raw rows `change` rewrites: a backend that holds more than its stores declare. */
const holding = (change: (rows: readonly RawRow[]) => readonly RawRow[]): ErasureContractTarget => {
  const real = sqliteErasureTarget();
  return {
    ...real,
    name: "SQLite with an undeclared field",
    world: async (context) => {
      const world = await real.world(context);
      return { ...world, rawRows: async () => change(await world.rawRows()) };
    },
  };
};

const NOTHING: StoreErasure = { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };

const failureOf = async (target: ErasureContractTarget, fragment: string): Promise<string> => {
  const cases = erasureCases(target, false).filter((one) => one.knownFailing === undefined);
  const failures: string[] = [];
  for (const one of cases)
    await one.run().catch((error: unknown) => {
      failures.push((error as Error).message);
    });
  expect(failures.length, `a broken store passed every case (${fragment})`).toBeGreaterThan(0);
  return failures.join("\n");
};

describe("#1472: stores broken on purpose fail the erasure contract", () => {
  it("one that skips a table: the failure names the field and the column", async () => {
    const target = broken((stores) =>
      stores.executionTrees === undefined
        ? stores
        : {
            ...stores,
            executionTrees: overriding(stores.executionTrees, "eraseData", () =>
              Promise.resolve(NOTHING),
            ),
          },
    );
    const text = await failureOf(target, "skipped table");
    expect(text).toContain("executionTrees.value of t-a/o-1 @ execution_tree_keys.value");
  });

  it("one that erases a neighbour's rows with its own: another tenant's canary is gone", async () => {
    const target = broken((stores) => {
      const mesh = stores.meshRequests;
      if (mesh === undefined || !isErasable(mesh)) return stores;
      const real = mesh.eraseData.bind(mesh);
      const takesNeighbour = async (request: Parameters<typeof real>[0]) => {
        await real({ ...request, scope: { kind: ErasureKind.Tenant, tenantId: "t-b" } });
        return await real(request);
      };
      return { ...stores, meshRequests: overriding(mesh, "eraseData", takesNeighbour) };
    });
    const text = await failureOf(target, "neighbour");
    expect(text).toContain("another's rows touched");
    expect(text).toContain("meshRequests.response of t-b");
  });

  it("one that forgets to anonymise: the actor's id is still in the rows, named", async () => {
    const target = broken((stores) => {
      const pauses = stores.pausedExecutions;
      if (pauses === undefined) return stores;
      return {
        ...stores,
        pausedExecutions: overriding(pauses, "anonymiseActor", () => Promise.resolve({})),
      };
    });
    const text = await failureOf(target, "no anonymisation");
    expect(text).toContain("still in the rows");
    expect(text).toContain("pauses");
  });

  it("one that never stores a field the plan planted: the plan names it", async () => {
    const target = broken((stores) => {
      const mesh = stores.meshRequests;
      if (mesh === undefined) return stores;
      const real = mesh.saveIfAbsent.bind(mesh);
      const dropsResponse = (record: Parameters<typeof real>[0]) =>
        real({ ...record, response: undefined });
      return { ...stores, meshRequests: overriding(mesh, "saveIfAbsent", dropsResponse) };
    });
    const text = await failureOf(target, "dropped field");
    expect(text).toContain("meshRequests.response of t-a/o-1");
  });

  it("a column no data map declares fails the no-undeclared case, named", async () => {
    const target = holding((rows) =>
      rows.map((row, index) =>
        index === 0 ? { ...row, cells: { ...row.cells, surprise: "x" } } : row,
      ),
    );
    const text = await failureOf(target, "undeclared column");
    expect(text).toContain("no data map");
    expect(text).toMatch(/\.surprise/);
  });

  it("a collection no data map declares fails the no-undeclared case, named", async () => {
    const target = holding((rows) => [...rows, { collection: "shadow_table", cells: { a: "1" } }]);
    const text = await failureOf(target, "undeclared collection");
    expect(text).toContain("shadow_table");
  });

  it("an empty world fails the no-undeclared case: it proves nothing", async () => {
    const target = holding(() => []);
    const text = await failureOf(target, "no rows");
    expect(text).toContain("proves nothing");
  });
});

describe("#1472: the columns the plan is excused from", () => {
  const target = (unplantable?: ReadonlyMap<string, string>): ErasureContractTarget => ({
    ...sqliteErasureTarget(),
    ...(unplantable === undefined ? {} : { unplantable }),
  });

  it("are the contract's own, and a backend's own by its own collection names", () => {
    const own = new Map([["agboss_pause_notices.problem", "a fixed code"]]);
    expect([...unplantableOf(target())].sort()).toStrictEqual([...UNPLANTABLE.keys()].sort());
    expect(unplantableOf(target(own)).has("agboss_pause_notices.problem")).toBe(true);
    for (const column of UNPLANTABLE.keys())
      expect(unplantableOf(target(own)).has(column)).toBe(true);
  });
});
