/**
 * #1471: each write an erased tree refuses has its case in the erasure contract, and each case fails a store that does not look
 * at the tree's mark inside that write — on both built-in stores, in memory and on SQLite. The real stores pass every one.
 */
import { describe, expect, it } from "vitest";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/contracts.js";
import type { ErasureTarget, StoreErasure } from "../../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import type { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";
import type {
  ErasureContractTarget,
  ErasureStores,
} from "../../../src/testing/contracts/erasure-data.js";
import { erasureRefusedCases } from "../../../src/testing/contracts/erasure-refused-cases.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";
import { inMemoryProbeTarget } from "../../infrastructure/contracts/in-memory-probe-world.js";

/** Takes the marks of every erased tree away; gives back what puts them there again. */
type Unmarked = (stores: ErasureStores) => () => void;

const unmarkedInMemory: Unmarked = ({ leases }) => {
  const database: unknown = Reflect.get(leases, "database");
  if (!(database instanceof InMemoryDatabase)) throw new Error("not the in-memory lease store");
  const marked = [...database.treeFences].filter(([, row]) => row.erasedAt !== undefined);
  for (const [key, row] of marked) database.treeFences.set(key, { ...row, erasedAt: undefined });
  return () => {
    for (const [key, row] of marked) database.treeFences.set(key, row);
  };
};

const unmarkedOnFile: Unmarked = ({ leases }) => {
  const { database } = Reflect.get(leases, "connection") as SqliteConnection;
  const marked = database
    .prepare("SELECT rowid AS at, erased_at FROM agboss_tree_fences WHERE erased_at IS NOT NULL")
    .all();
  database.exec("UPDATE agboss_tree_fences SET erased_at = NULL");
  return () => {
    const mark = database.prepare("UPDATE agboss_tree_fences SET erased_at = ? WHERE rowid = ?");
    for (const row of marked) mark.run(Number(row.erased_at), Number(row.at));
  };
};

/** An in-memory checkpointer's second guard, its own memory of what it erased, gone: it deletes the trees' threads and notes nothing. */
const forgetful =
  (saver: InMemoryCheckpointSaver) =>
  async ({ keys }: ErasureTarget): Promise<StoreErasure> => {
    for (const root of (await keys()).roots) await saver.deleteThread(root);
    return { erased: {}, tombstoned: {}, cleared: {}, notSelected: [] };
  };

/** `store` whose every call sees no mark: what a store that forgot the check does. */
const blind = <T extends object>(store: T, unmark: () => () => void): T =>
  new Proxy(store, {
    get: (target, name): unknown => {
      const member: unknown = Reflect.get(target, name, target);
      if (name === "builds" && typeof member === "object" && member !== null)
        return blind(member, unmark);
      if (name === "eraseData" && target instanceof InMemoryCheckpointSaver)
        return forgetful(target);
      if (typeof member !== "function" || name === "constructor" || name === "eraseData")
        return typeof member === "function" ? (member as () => unknown).bind(target) : member;
      return async (...args: unknown[]): Promise<unknown> => {
        const mark = unmark();
        try {
          return await (Reflect.apply(member, target, args) as unknown);
        } finally {
          mark();
        }
      };
    },
  });

const blinded = (real: ErasureContractTarget, unmarked: Unmarked): ErasureContractTarget => ({
  ...real,
  world: async (context) => {
    const world = await real.world(context);
    const { leases, ...others } = world.stores;
    const blinds: Partial<ErasureStores> = Object.fromEntries(
      Object.entries(others).map(([name, store]) => [
        name,
        blind(store, () => unmarked(world.stores)),
      ]),
    );
    const stores: ErasureStores = { ...blinds, leases };
    return { ...world, stores };
  },
});

describe.each([
  { target: inMemoryProbeTarget(), unmarked: unmarkedInMemory },
  { target: sqliteErasureTarget(), unmarked: unmarkedOnFile },
])("#1471: the writes an erased tree refuses ($target.name)", ({ target, unmarked }) => {
  const refused = (of: ErasureContractTarget) =>
    erasureRefusedCases(of).filter(({ name }) => name.includes("is refused with"));
  const broken = refused(blinded(target, unmarked));

  for (const [at, { name, run }] of refused(target).entries()) {
    it(name, run);
    it(`${name}: a store that does not look at the mark is caught`, async () => {
      await expect(broken[at]?.run()).rejects.toThrow("resolved");
    });
  }

  for (const { name, run } of erasureRefusedCases(target).filter(({ name: of }) =>
    of.includes("while its tree is marked"),
  ))
    it(name, run);

  it("there is a case for each of the 16 writes", () => {
    expect(broken).toHaveLength(16);
  });
});
