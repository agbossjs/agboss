/** #1356: the cluster lease over a database row: the order and the count of its calls, and the mirrors' idempotence. */
import { describe, expect, it, vi } from "vitest";
import { StoreError } from "../../../src/core/error-families/store-errors.js";
import { idStoreClassOf } from "../../../src/application/id-store-class.js";
import { InterruptMode } from "../../../src/app/interrupt-types.js";
import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import {
  ClusterExecutionLeaseRepository,
  ClusterLeaseSyncOutcome,
  MirroredLeaseState,
} from "../../../src/infrastructure/cluster-lease.js";
import { EXECUTION_ID_STORE } from "../../../src/infrastructure/execution-id-store.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryCluster } from "../../../src/infrastructure/in-memory-cluster-lease.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { seconds } from "../../../src/units/index.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "../contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const LEASE = seconds(30);
const NOW = new Date("2026-01-05T09:00:00.000Z");
const lease = (token: number, holder = "a") => ({
  ...TREE,
  holderInstanceId: holder,
  token,
  expiresAt: NOW,
  remaining: LEASE,
});

function world() {
  const database = new InMemoryDatabase();
  const cluster = new InMemoryCluster(() => NOW);
  const store = new InMemoryExecutionLeaseRepository(
    { now: () => NOW } as never,
    applicationContextOf({
      name: "cluster-1356",
      version: "1.0.0",
      instanceId: "a",
      startedAt: new Date(0),
    }),
    database,
  );
  const coordinator = cluster.coordinatorOf("a");
  const leases = new ClusterExecutionLeaseRepository(coordinator, store);
  return { cluster, coordinator, store, leases };
}

describe("#1356: the cluster lease repository delegates and counts", () => {
  it("is of the cluster's backend and pings the cluster", async () => {
    const { coordinator, leases } = world();
    const ping = vi.spyOn(coordinator, "ping");
    expect(ClusterExecutionLeaseRepository.store).toEqual({ backend: "cluster" });
    await leases.ping();
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("renews and yields in the cluster alone", async () => {
    const { coordinator, store, leases } = world();
    const held = await leases.acquire("default", "root-1", LEASE);
    if (held === undefined) throw new Error("the lease is free");
    const renew = vi.spyOn(coordinator, "renew");
    const yielded = vi.spyOn(coordinator, "yield");
    const mirrored = vi.spyOn(store, "syncClusterLease");

    const renewed = await leases.renew(held, LEASE);
    const gave = await leases.yield(held);

    expect(renew).toHaveBeenCalledWith(held, LEASE);
    expect(renewed).toBe(await renew.mock.results[0]?.value);
    expect(yielded).toHaveBeenCalledWith(held);
    expect(gave).toBe(await yielded.mock.results[0]?.value);
    expect(mirrored).not.toHaveBeenCalled();
  });

  it("an end is written to the row with its kind, before the cluster's", async () => {
    const { coordinator, store, leases } = world();
    const order: string[] = [];
    const end = vi.spyOn(store, "endClusterLease").mockImplementation(async (_held, kind) => {
      order.push(`row ${kind.isRetired ? "retired" : "released"}`);
    });
    vi.spyOn(coordinator, "release").mockImplementation(() => {
      order.push("cluster release");
      return Promise.resolve();
    });
    vi.spyOn(coordinator, "retire").mockImplementation(() => {
      order.push("cluster retire");
      return Promise.resolve();
    });
    const held = lease(1);

    await leases.release(held);
    await leases.retire(held);

    expect(end).toHaveBeenNthCalledWith(1, held, { isRetired: false });
    expect(end).toHaveBeenNthCalledWith(2, held, { isRetired: true });
    expect(order).toEqual(["row released", "cluster release", "row retired", "cluster retire"]);
  });

  it("a take whose row stays ahead is tried three times, each given back, then fails as behind", async () => {
    const { coordinator, store, leases } = world();
    await store.syncClusterLease(lease(99));
    const acquire = vi.spyOn(coordinator, "acquire");
    const release = vi.spyOn(coordinator, "release");
    const raise = vi.spyOn(coordinator, "raiseEpoch").mockImplementation(() => {
      if (acquire.mock.calls.length > 10) throw new Error("too many takes");
      return Promise.resolve();
    });

    const error: unknown = await leases
      .acquire("default", "root-1", LEASE)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(StoreError.ClusterLeaseBehind);
    expect((error as Error).message).toContain(
      "the cluster's lease of execution root-1 stays behind the database's lease row",
    );
    expect(acquire).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
    expect(raise).toHaveBeenCalledTimes(3);
    expect(raise).toHaveBeenCalledWith(TREE, 99);
  });

  it("a take of a retired row gives the cluster's lease back and is none, with no second try", async () => {
    const { coordinator, store, leases } = world();
    await store.syncClusterLease(lease(5));
    await store.endClusterLease(lease(5), { isRetired: true });
    const acquire = vi.spyOn(coordinator, "acquire");
    const release = vi.spyOn(coordinator, "release");
    const raise = vi.spyOn(coordinator, "raiseEpoch");

    expect(await leases.acquire("default", "root-1", LEASE)).toBeUndefined();

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(raise).not.toHaveBeenCalled();
  });

  it("a reclaim the cluster refuses mirrors nothing", async () => {
    const { coordinator, store, leases } = world();
    vi.spyOn(coordinator, "reclaim").mockResolvedValue(undefined);
    const sync = vi.spyOn(store, "syncClusterLease");

    expect(await leases.reclaim(lease(1), LEASE)).toBeUndefined();
    expect(sync).not.toHaveBeenCalled();
  });

  it("a reclaim is mirrored as one, and handed out only when the row holds it", async () => {
    const { coordinator, store, leases } = world();
    const taken = lease(2);
    vi.spyOn(coordinator, "reclaim").mockResolvedValue(taken);
    const sync = vi.spyOn(store, "syncClusterLease");
    const release = vi.spyOn(coordinator, "release");

    expect(await leases.reclaim(lease(1), LEASE)).toBe(taken);
    expect(sync).toHaveBeenCalledWith(taken, { isReclaim: true });
    expect(release).not.toHaveBeenCalled();
  });

  it("a reclaim behind the row, or into a retired one, gives the cluster's lease back", async () => {
    const { coordinator, store, leases } = world();
    await store.syncClusterLease(lease(9));
    const taken = lease(2);
    vi.spyOn(coordinator, "reclaim").mockResolvedValue(taken);
    const release = vi.spyOn(coordinator, "release");

    const behind: unknown = await leases.reclaim(lease(1), LEASE).catch((e: unknown) => e);
    expect(behind).toBeInstanceOf(StoreError.ClusterLeaseBehind);
    expect((behind as Error).message).toContain("execution root-1 stays behind");
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(taken);

    await store.endClusterLease(lease(9), { isRetired: true });
    expect(await leases.reclaim(lease(1), LEASE)).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe("#1356: the mirrors of a cluster lease", () => {
  const stores = {
    "in-memory": () => {
      const { store } = world();
      return store;
    },
    SQLite: () =>
      new SqliteExecutionLeaseRepository(
        connectionTo(temporarySqlitePath()),
        { now: () => NOW } as never,
        applicationOn(temporarySqlitePath(), "a"),
      ),
  };

  describe.each(Object.entries(stores))("on %s", (_name, make) => {
    it("the same lease is written again, a lower token and another holder at the token are behind, a higher one is taken", async () => {
      const store = make();
      expect(await store.syncClusterLease(lease(3))).toEqual({
        outcome: ClusterLeaseSyncOutcome.Synced,
      });
      expect(await store.syncClusterLease(lease(3))).toEqual({
        outcome: ClusterLeaseSyncOutcome.Synced,
      });
      expect(await store.syncClusterLease(lease(2, "b"))).toEqual({
        outcome: ClusterLeaseSyncOutcome.Behind,
        rowToken: 3,
      });
      expect(await store.syncClusterLease(lease(3, "b"))).toEqual({
        outcome: ClusterLeaseSyncOutcome.Behind,
        rowToken: 3,
      });
      // a higher token of another holder is a take
      expect(await store.syncClusterLease(lease(4, "b"))).toEqual({
        outcome: ClusterLeaseSyncOutcome.Synced,
      });
      expect(await store.mirroredLeaseOf(TREE)).toEqual({
        token: 4,
        holderInstanceId: "b",
        state: MirroredLeaseState.Held,
      });
    });

    it("says nothing of a tree with no row, and each state of a row as it is", async () => {
      const store = make();
      expect(await store.mirroredLeaseOf(TREE)).toBeUndefined();

      await store.syncClusterLease(lease(1));
      expect(await store.mirroredLeaseOf(TREE)).toMatchObject({ state: MirroredLeaseState.Held });
      await store.endClusterLease(lease(1), { isRetired: false });
      expect(await store.mirroredLeaseOf(TREE)).toMatchObject({
        token: 1,
        holderInstanceId: "a",
        state: MirroredLeaseState.Released,
      });
      await store.syncClusterLease(lease(2));
      await store.endClusterLease(lease(2), { isRetired: true });
      expect(await store.mirroredLeaseOf(TREE)).toMatchObject({
        token: 2,
        state: MirroredLeaseState.Retired,
      });
    });

    it("a reclaim's mirror raises the fence of an Immediate pause, an acquire's does not", async () => {
      const store = make();
      await store.syncClusterLease(lease(1));
      await store.requestPause(TREE, { mode: InterruptMode.Immediate });
      await store.syncClusterLease(lease(2));
      // the pause fenced the token it found; an acquire's mirror leaves the fence there
      expect((await store.pauseOf(TREE)).fencedThroughToken).toBe(1);
      await store.syncClusterLease(lease(3), { isReclaim: true });
      expect((await store.pauseOf(TREE)).fencedThroughToken).toBe(3);
    });
  });
});

describe("#1356: the class bound to the execution ids' token", () => {
  class Bound {
    readonly bound = true;
  }
  class Other {
    readonly bound = false;
  }

  it("is the class of the provider of the token, among anything a list may hold", () => {
    const providers = [
      null as never,
      "text" as never,
      7 as never,
      { provide: "other-token", useClass: Other } as never,
      { useClass: Other } as never,
      { provide: EXECUTION_ID_STORE } as never,
      { provide: EXECUTION_ID_STORE, useClass: Bound } as never,
    ];
    expect(idStoreClassOf(providers)).toBe(Bound);
  });

  it("is none when no provider binds a class to the token", () => {
    expect(
      idStoreClassOf([
        null as never,
        { provide: EXECUTION_ID_STORE, useValue: 1 } as never,
        { provide: "other-token", useClass: Other } as never,
      ]),
    ).toBeUndefined();
    expect(idStoreClassOf([])).toBeUndefined();
  });
});
