/**
 * #1472 AC1 / AC2: a store broken on purpose fails the erasure contract, and the failure names it. One that skips a table, one
 * that erases a neighbour's rows with its own, one that forgets to anonymise, one that never stores a field the plan planted.
 */
import { setImmediate } from "node:timers/promises";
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
import { erasedWriteOf } from "../../../src/infrastructure/erasure-write.js";
import { ErasureKind, isErasable } from "../../../src/infrastructure/execution-erasure.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";
import type { SqliteConnection } from "../../../src/infrastructure/sqlite/sqlite-connection.js";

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

/**
 * The failures of the contract on `target`, case by case until they hold every one of `expected`: the cases after that could
 * only add text, and running them all for each broken store took the test past its limit on a CI runner (#1253).
 */
const expectFailure = async (
  target: ErasureContractTarget,
  ...expected: readonly (string | RegExp)[]
): Promise<void> => {
  const cases = erasureCases(target, false).filter((one) => one.knownFailing === undefined);
  const failures: string[] = [];
  const holds = (fragment: string | RegExp): boolean => {
    const text = failures.join("\n");
    return typeof fragment === "string" ? text.includes(fragment) : fragment.test(text);
  };
  for (const one of cases) {
    await one.run().catch((error: unknown) => {
      failures.push((error as Error).message);
    });
    if (failures.length > 0 && expected.every(holds)) break;
  }
  expect(failures.length, `a broken store passed every case (${String(expected)})`).toBeGreaterThan(
    0,
  );
  for (const fragment of expected) expect(failures.join("\n")).toMatch(fragment);
};

describe("#1472: stores broken on purpose fail the erasure contract", () => {
  it("a root queue that erases by the thread's id takes another owner's roots: the shared-thread case fails (#1609)", async () => {
    const target = broken((stores) => {
      const { rootQueue } = stores;
      if (rootQueue === undefined || !isErasable(rootQueue)) throw new Error("no root queue");
      const connection = Reflect.get(rootQueue, "connection") as SqliteConnection;
      const eraseData = async (request: Parameters<typeof rootQueue.eraseData>[0]) => {
        const { threads } = await request.keys();
        for (const threadId of threads)
          connection.database
            .prepare("DELETE FROM root_execution_queue WHERE tenant_id = ? AND thread_id = ?")
            .run(request.scope.tenantId, threadId);
        return rootQueue.eraseData(request);
      };
      return { ...stores, rootQueue: overriding(rootQueue, "eraseData", eraseData) };
    });
    const shared = erasureCases(target, false).filter((one) =>
      one.name.includes("on the same thread id"),
    );

    expect(shared).toHaveLength(1);
    await expect(shared[0]?.run()).rejects.toThrow(/undefined/);
  });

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
    await expectFailure(target, "executionTrees.value of t-a/o-1 @ execution_tree_keys.value");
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
    await expectFailure(target, "another's rows touched", "meshRequests.response of t-b");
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
    await expectFailure(target, "still in the rows", "pauses");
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
    await expectFailure(target, "meshRequests.response of t-a/o-1");
  });

  it("one that never keeps a feedback entry, an anomaly mark or a pause's externalRef: the plan names each", async () => {
    const target = broken((stores) => {
      const { executionHistory, pausedExecutions } = stores;
      if (executionHistory === undefined || pausedExecutions === undefined) return stores;
      const real = pausedExecutions.markSentByTenantIdAndPauseId.bind(pausedExecutions);
      return {
        ...stores,
        executionHistory: overriding(
          overriding(executionHistory, "appendFeedback", () => Promise.resolve(true)),
          "markAnomaly",
          () => Promise.resolve(true),
        ),
        pausedExecutions: overriding(
          pausedExecutions,
          "markSentByTenantIdAndPauseId",
          (tenantId: string, pauseId: string, recipients: Parameters<typeof real>[2]) =>
            real(tenantId, pauseId, recipients),
        ),
      };
    });
    await expectFailure(
      target,
      "executionHistory.feedback of t-a/o-1",
      "executionHistory.anomaly of t-a/o-1",
      "pausedExecutions.externalRef of t-a/o-1",
    );
  });

  it("a column no data map declares fails the no-undeclared case, named", async () => {
    const target = holding((rows) =>
      rows.map((row, index) =>
        index === 0 ? { ...row, cells: { ...row.cells, surprise: "x" } } : row,
      ),
    );
    await expectFailure(target, "no data map", /\.surprise/);
  });

  it("a collection no data map declares fails the no-undeclared case, named", async () => {
    const target = holding((rows) => [...rows, { collection: "shadow_table", cells: { a: "1" } }]);
    await expectFailure(target, "shadow_table");
  });

  it("an empty world fails the no-undeclared case: it proves nothing", async () => {
    const target = holding(() => []);
    await expectFailure(target, "proves nothing");
  });
});

describe("#1604: a lease store that writes an operator's pause onto an erased tree fails the erasure contract", () => {
  /** SQLite's pause before #1604: the reason and the mark written whatever `erased_at` says. */
  const writesAfterErasure = broken((stores) => {
    const connection = Reflect.get(stores.leases, "connection") as SqliteConnection;
    const pausedAnyway = (
      tree: { tenantId: string; rootExecutionId: string },
      request: { reason?: string },
    ) => {
      connection.database
        .prepare(
          `UPDATE agboss_tree_fences SET is_externally_paused = 1, external_pause_reason = ?
           WHERE tenant_id = ? AND root_execution_id = ?`,
        )
        .run(JSON.stringify(request.reason ?? null), tree.tenantId, tree.rootExecutionId);
      return Promise.resolve();
    };
    return { ...stores, leases: overriding(stores.leases, "requestPause", pausedAnyway) };
  });

  it("fails the pause's late-writer case, naming the reason left in agboss_tree_fences", async () => {
    const [late] = erasureCases(writesAfterErasure).filter((one) =>
      one.name.startsWith("an operator's pause of the lease store"),
    );
    if (late === undefined)
      throw new Error("the erasure contract has no late pause of the lease store");

    const error: unknown = await late.run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("written after the erasure");
    expect((error as Error).message).toContain(
      "leases.pauseReason of t-a/o-1 @ agboss_tree_fences",
    );
  });

  it("the core's SQLite lease store passes the lease store's late-writer cases", async () => {
    const late = erasureCases(sqliteErasureTarget()).filter((one) =>
      one.name.includes("of the lease store"),
    );
    expect(late).toHaveLength(4);
    for (const one of late) await one.run();
  });
});

describe("#1609: a record store that guards an erased tree's writes badly fails the erasure contract", () => {
  type Records = NonNullable<ErasureStores["records"]>;
  type Thread = Parameters<Records["createThread"]>[0];

  /** The SQLite target with `createThread` made by `make` from the real store and the file it is on. */
  const threadsBy = (
    make: (records: Records, isErased: (thread: Thread) => boolean) => Records["createThread"],
  ) =>
    broken((stores) => {
      const { records } = stores;
      if (records === undefined) return stores;
      const connection = Reflect.get(stores.leases, "connection") as SqliteConnection;
      const isErased = ({ tenantId, rootExecutionId }: Thread): boolean =>
        connection.database
          .prepare(
            `SELECT 1 FROM agboss_tree_fences
             WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL`,
          )
          .get(tenantId, rootExecutionId ?? "") !== undefined;
      return { ...stores, records: overriding(records, "createThread", make(records, isErased)) };
    });

  /** The error of the one case about a created thread whose name has `fragment`; `undefined` when it passes. */
  const errorOf = async (target: ErasureContractTarget, fragment: string): Promise<unknown> => {
    const found = erasureCases(target).filter(
      (one) => one.name.startsWith("a thread created") && one.name.includes(fragment),
    );
    expect(found).toHaveLength(1);
    return found[0]?.run().then(
      () => undefined,
      (error: unknown) => error,
    );
  };

  const unguarded = (records: Records, thread: Thread) =>
    records.createThread({ ...thread, rootExecutionId: undefined });

  it("a refusal that is a plain error, not ExecutionError.Erased, fails: the app reads it as a store's failure", async () => {
    const target = threadsBy(
      (records, isErased) => (thread) =>
        isErased(thread) ? Promise.reject(new Error("erased")) : unguarded(records, thread),
    );

    expect(await errorOf(target, "is refused with")).toBeInstanceOf(Error);
  });

  it("a write with no guard fails both cases", async () => {
    const target = threadsBy((records) => (thread) => unguarded(records, thread));

    expect(await errorOf(target, "is refused with")).toBeInstanceOf(Error);
    expect(String(await errorOf(target, "while its tree is marked"))).toContain(
      "written beside the erasure and left",
    );
  });

  it("a check and then an insert, with no lock between them, passes the late case and fails the race", async () => {
    const target = threadsBy((records, isErased) => async (thread) => {
      if (isErased(thread))
        throw erasedWriteOf(
          { tenantId: thread.tenantId, rootExecutionId: thread.rootExecutionId ?? "" },
          "createThread",
        );
      // the round trip between the two statements: the erasure marks and deletes in it
      for (let turn = 0; turn < 4; turn += 1) await setImmediate();
      return unguarded(records, thread);
    });

    expect(await errorOf(target, "is refused with")).toBeUndefined();
    expect(String(await errorOf(target, "while its tree is marked"))).toContain(
      "written beside the erasure and left",
    );
  });

  it("a set with no record store skips the cases", async () => {
    const target = broken(({ records: _records, ...rest }) => rest);
    expect(await errorOf(target, "is refused with")).toBeUndefined();
    expect(await errorOf(target, "while its tree is marked")).toBeUndefined();
  });
});

describe("#1472: a set with fewer stores skips honestly", () => {
  const without = (drop: readonly ("executionHistory" | "pausedExecutions")[]) =>
    broken(({ executionHistory, pausedExecutions, ...rest }) => ({
      ...rest,
      ...(drop.includes("executionHistory") ? {} : { executionHistory }),
      ...(drop.includes("pausedExecutions") ? {} : { pausedExecutions }),
    }));

  it("no history store: no history canary is planted, so none is missing from the rows", async () => {
    const plan = erasureCases(without(["executionHistory"]), false).find((one) =>
      one.name.startsWith("the plan plants a canary"),
    );
    expect(plan).toBeDefined();
    await plan?.run();
  });

  it("neither pauses nor history: the actor and the sole-assignee cases skip, they do not prove", async () => {
    const cases = erasureCases(without(["executionHistory", "pausedExecutions"])).filter((one) =>
      /anonymisation leaves|one assignee/.test(one.name),
    );
    expect(cases.length).toBe(2);
    for (const one of cases) await one.run();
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
