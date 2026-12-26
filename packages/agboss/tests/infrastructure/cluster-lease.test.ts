/**
 * #1321e (D6): a lease store on a cluster beside the database's lease row. The cluster decides who
 * holds the lease; the row is the authority for token, stop mark, pause and fence, written first —
 * on the core's in-memory database and cluster double, and on SQLite.
 */
import { describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import {
  ClusterExecutionLeaseRepository,
  ClusterLeaseSyncOutcome,
  MirroredLeaseState,
} from "../../src/infrastructure/cluster-lease.js";
import { BeginUndoAnswer, UndoScope, UndoState } from "../../src/infrastructure/execution-undo.js";
import { isInMemoryLeaseHeld } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { ErasureKind, ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryCluster } from "../../src/infrastructure/in-memory-cluster-lease.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { memoryStatusLog, StatusTrigger, ThreadStatus } from "../../src/turns/index.js";
import { seconds } from "../../src/units/index.js";
import {
  executionLeaseClusterContract,
  type ClusterLeaseSet,
} from "../../src/testing/contracts/index.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import {
  applicationOn,
  connectionTo,
  inMemoryTarget,
  temporarySqlitePath,
} from "./contracts/store-kinds.js";

const TREE = { tenantId: "default", rootExecutionId: "root-1" } as const;
const LEASE = seconds(30);

/** One instance's pair over a shared database and cluster, each with an outage switch. */
function pairOf(database: InMemoryDatabase, cluster: InMemoryCluster, now: () => Date, id: string) {
  const application = applicationContextOf({
    name: "cluster-test",
    version: "1.0.0",
    instanceId: id,
    startedAt: new Date(0),
  });
  const store = new InMemoryExecutionLeaseRepository(
    { now: () => now() } as never,
    application,
    database,
  );
  let isDatabaseDown = false;
  const guarded = new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (isDatabaseDown) return Promise.reject(new Error("the database is down"));
        return Reflect.apply(value, target, args) as unknown;
      };
    },
  });
  return {
    leases: new ClusterExecutionLeaseRepository(cluster.coordinatorOf(id), guarded),
    database: store,
    setDatabaseDown: (isDown: boolean) => {
      isDatabaseDown = isDown;
    },
  };
}

describe("#1321e: the cluster's lease is mirrored into the database row first", () => {
  const now = new Date("2026-01-05T09:00:00.000Z");
  const world = () => {
    const database = new InMemoryDatabase();
    const clock = { value: now };
    const cluster = new InMemoryCluster(() => clock.value);
    return {
      clock,
      cluster,
      database,
      one: pairOf(database, cluster, () => clock.value, "a"),
      two: pairOf(database, cluster, () => clock.value, "b"),
    };
  };

  it("a take is in the row (held, for good) when it is handed out", async () => {
    const { one } = world();

    const held = await one.leases.acquire("default", "root-1", LEASE);

    expect(held?.token).toBe(1);
    expect(held?.takenOverFrom).toBeUndefined();
    expect("takenOverFrom" in (held ?? {})).toBe(false);
    expect(await one.database.mirroredLeaseOf(TREE)).toEqual({
      token: 1,
      holderInstanceId: "a",
      state: MirroredLeaseState.Held,
    });
  });

  it("an expired cluster lease not yet taken passes beginUndo/finishUndo like every other fenced write on the mirrored row; once taken over it answers lease-lost", async () => {
    const { one, two, clock, database } = world();
    const held = await one.leases.acquire("default", "root-1", LEASE);
    if (held === undefined) throw new Error("no lease");
    const caller = {
      leaseExecutionId: held.rootExecutionId,
      token: held.token,
      holderInstanceId: held.holderInstanceId,
    };
    const part = { undoId: "b".repeat(64), scope: UndoScope.Part };

    clock.value = new Date(now.getTime() + seconds(31));

    // the cluster itself calls the lease expired, while the mirrored row keeps CLUSTER_LEASE_EXPIRY
    expect(await one.leases.renew(held, LEASE)).toBeUndefined();
    expect(
      isInMemoryLeaseHeld(
        database,
        { now: () => clock.value },
        {
          tenantId: TREE.tenantId,
          leaseExecutionId: held.rootExecutionId,
          token: held.token,
          holderInstanceId: held.holderInstanceId,
        },
      ),
    ).toBe(true);
    expect(await one.leases.beginUndo(TREE, caller, part)).toBe(BeginUndoAnswer.Begun);
    expect(await one.leases.finishUndo(TREE, caller, part.undoId)).toBe(true);

    const next = await two.leases.acquire("default", "root-1", LEASE);
    expect(next).toMatchObject({ token: 2, holderInstanceId: "b" });
    expect(await one.leases.beginUndo(TREE, caller, part)).toBe(BeginUndoAnswer.LeaseLost);
    expect(await one.leases.finishUndo(TREE, caller, part.undoId)).toBe(false);
  });

  it("a takeover already made in the cluster while syncClusterLease has not committed yet lets the stale holder write to the row, but never hands the lease to the new holder first", async () => {
    const { one, two, cluster, clock, database } = world();
    const held = await one.leases.acquire("default", "root-1", LEASE);
    if (held === undefined) throw new Error("no lease");
    const stale = {
      leaseExecutionId: held.rootExecutionId,
      token: held.token,
      holderInstanceId: held.holderInstanceId,
    };
    const part = { undoId: "b".repeat(64), scope: UndoScope.Part };
    const other = { undoId: "c".repeat(64), scope: UndoScope.Part };
    const leaseRef = {
      tenantId: TREE.tenantId,
      leaseExecutionId: held.rootExecutionId,
      token: held.token,
      holderInstanceId: held.holderInstanceId,
    };

    let releaseSync: (() => void) | undefined;
    let syncEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      syncEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    const realSync = two.database.syncClusterLease.bind(two.database);
    const pausedStore = new Proxy(two.database, {
      get(target, property, receiver) {
        if (property === "syncClusterLease") {
          return async (...args: Parameters<typeof realSync>) => {
            syncEntered?.();
            await gate;
            return realSync(...args);
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const pausedTwo = new ClusterExecutionLeaseRepository(cluster.coordinatorOf("b"), pausedStore);

    clock.value = new Date(now.getTime() + seconds(31));
    let isSecondResolved = false;
    const taking = pausedTwo.acquire("default", "root-1", LEASE).then((lease) => {
      isSecondResolved = true;
      return lease;
    });
    await entered;

    // the cluster already moved to token 2 (old holder cannot renew), while the database row is still token 1
    expect(await one.leases.renew(held, LEASE)).toBeUndefined();
    expect(isSecondResolved).toBe(false);
    expect(await two.database.mirroredLeaseOf(TREE)).toEqual({
      token: 1,
      holderInstanceId: "a",
      state: MirroredLeaseState.Held,
    });
    // in that window every database-fenced write sees token 1 as live: beginUndo behaves the same as isInMemoryLeaseHeld
    expect(isInMemoryLeaseHeld(database, { now: () => clock.value }, leaseRef)).toBe(true);
    expect(await one.leases.beginUndo(TREE, stale, part)).toBe(BeginUndoAnswer.Begun);
    expect((await two.database.markedOf(TREE)).undos).toEqual([
      { ...part, state: UndoState.Begun },
    ]);

    // once syncClusterLease commits, the new holder receives token 2 and the stale holder is refused
    releaseSync?.();
    const next = await taking;
    expect(next).toMatchObject({ token: 2, holderInstanceId: "b" });
    expect(isInMemoryLeaseHeld(database, { now: () => clock.value }, leaseRef)).toBe(false);
    expect(await one.leases.beginUndo(TREE, stale, other)).toBe(BeginUndoAnswer.LeaseLost);
    expect(await one.leases.finishUndo(TREE, stale, part.undoId)).toBe(false);
    expect((await two.database.markedOf(TREE)).undos).toEqual([
      { ...part, state: UndoState.Begun },
    ]);
  });

  it("#1596: the database's data map is the database store's class's, through a proxy over it; none for a store of no class", () => {
    const { one, cluster } = world();

    expect(one.leases.databaseDataMap()).toBe(InMemoryExecutionLeaseRepository.dataMap);
    expect(one.leases.databaseBackend()).toBe("in-memory");
    expect(
      new ClusterExecutionLeaseRepository(
        cluster.coordinatorOf("c"),
        Object.create(null) as never,
      ).databaseDataMap(),
    ).toBeUndefined();
    expect(
      new ClusterExecutionLeaseRepository(
        cluster.coordinatorOf("c"),
        Object.create(null) as never,
      ).databaseBackend(),
    ).toBeUndefined();
    expect(
      new ClusterExecutionLeaseRepository(
        cluster.coordinatorOf("c"),
        {} as never,
      ).databaseDataMap(),
    ).toBeUndefined();
  });

  it("with the database down the take fails closed and the cluster's lease is given back", async () => {
    const { one, two } = world();
    one.setDatabaseDown(true);

    await expect(one.leases.acquire("default", "root-1", LEASE)).rejects.toThrow(
      "database is down",
    );

    expect(await two.leases.acquire("default", "root-1", LEASE)).toMatchObject({ token: 2 });
  });

  it("delegates demand reads and treeGoneOf, and exposes filterLiveLeases only when the coordinator provides it", async () => {
    const { one, cluster } = world();
    const coordinator = cluster.coordinatorOf("a");
    const filterLiveLeases = () => Promise.resolve(new Set(["root-1"]));
    const withFilter = new ClusterExecutionLeaseRepository(
      new Proxy(coordinator, {
        get(target, prop, receiver) {
          if (prop === "filterLiveLeases") return filterLiveLeases;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      }),
      one.database,
    );
    const desc = Object.getOwnPropertyDescriptor(withFilter, "filterLiveLeases");
    expect(desc?.configurable).toBe(true);
    expect(desc?.enumerable).toBe(true);
    expect(await withFilter.filterLiveLeases?.([])).toEqual(new Set(["root-1"]));

    const withoutFilter = new ClusterExecutionLeaseRepository(
      new Proxy(coordinator, {
        get(target, prop, receiver) {
          if (prop === "filterLiveLeases") return undefined;
          return Reflect.get(target, prop, receiver) as unknown;
        },
      }),
      one.database,
    );
    expect(Reflect.get(withoutFilter, "filterLiveLeases")).toBeUndefined();

    expect(await one.leases.treeGoneOf({ tenantId: "default", executionId: "root-1" })).toBe(
      await one.database.treeGoneOf({ tenantId: "default", executionId: "root-1" }),
    );
    await one.database.markErased({ tenantId: "default", rootExecutionId: "root-1" });
    expect(await one.leases.treeGoneOf({ tenantId: "default", executionId: "root-1" })).toBe(
      TreeGone.Erased,
    );
    expect(await one.leases.countUnfinishedErasures?.()).toBe(0);
  });

  it("on persistent Behind after a lost holder, the final attempt leaves the lease to expire instead of releasing it; Retired always releases", async () => {
    const { one, two, clock, cluster } = world();
    await one.leases.acquire("default", "root-1", LEASE);
    clock.value = new Date(now.getTime() + seconds(31));

    const released: number[] = [];
    const coord = cluster.coordinatorOf("b");
    const spyCoord = new Proxy(coord, {
      get(target, prop, receiver) {
        if (prop === "release")
          return async (lease: Parameters<typeof coord.release>[0]) => {
            released.push(lease.token);
            await target.release(lease);
          };
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const alwaysBehind = new Proxy(two.database, {
      get(target, prop, receiver) {
        if (prop === "syncClusterLease")
          return () => Promise.resolve({ outcome: ClusterLeaseSyncOutcome.Behind, rowToken: 99 });
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const behindPair = new ClusterExecutionLeaseRepository(spyCoord, alwaysBehind);
    await expect(behindPair.acquire("default", "root-1", LEASE)).rejects.toMatchObject({
      code: "store.cluster-lease-behind",
    });
    // attempts 1 and 2 release; attempt 3 leaves the lost-holder takeover to expire
    expect(released).toHaveLength(2);

    released.length = 0;
    clock.value = new Date(clock.value.getTime() + seconds(31));
    let calls = 0;
    const retiredOnThird = new Proxy(two.database, {
      get(target, prop, receiver) {
        if (prop === "syncClusterLease") {
          return () => {
            calls += 1;
            return Promise.resolve(
              calls < 3
                ? { outcome: ClusterLeaseSyncOutcome.Behind, rowToken: 99 }
                : { outcome: ClusterLeaseSyncOutcome.Retired },
            );
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const retiredPair = new ClusterExecutionLeaseRepository(spyCoord, retiredOnThird);
    expect(await retiredPair.acquire("default", "root-1", LEASE)).toBeUndefined();
    expect(released).toHaveLength(3);
  });

  it("#1882: a holder that was lost is still named when the row is ahead and the take is asked again", async () => {
    const { one, two, clock } = world();
    await one.leases.acquire("default", "root-1", LEASE);
    const row = { ...TREE, holderInstanceId: "a", token: 9, expiresAt: now, remaining: LEASE };
    await one.database.syncClusterLease(row);
    clock.value = new Date(now.getTime() + seconds(31));

    const next = await two.leases.acquire("default", "root-1", LEASE);

    expect(next?.token).toBeGreaterThan(9);
    expect(next?.takenOverFrom).toEqual({ holderInstanceId: "a", token: 1 });
  });

  it("#1882: a takeover the database cannot take in is not given back: the next take is a takeover too", async () => {
    const { one, two, clock } = world();
    await one.leases.acquire("default", "root-1", LEASE);
    clock.value = new Date(now.getTime() + seconds(31));
    two.setDatabaseDown(true);
    await expect(two.leases.acquire("default", "root-1", LEASE)).rejects.toThrow(
      "database is down",
    );
    two.setDatabaseDown(false);

    expect(await one.leases.acquire("default", "root-1", LEASE)).toBeUndefined();
    clock.value = new Date(now.getTime() + seconds(62));
    expect(await one.leases.acquire("default", "root-1", LEASE)).toMatchObject({
      takenOverFrom: { holderInstanceId: "b", token: 2 },
    });
  });

  it("a cluster that forgot its counters is raised past the row, never a stale token", async () => {
    const { one, cluster } = world();
    await one.leases.acquire("default", "root-1", LEASE);
    await one.database.syncClusterLease({
      ...TREE,
      holderInstanceId: "a",
      token: 9,
      expiresAt: now,
      remaining: LEASE,
    });
    cluster.forgetCounters();

    const next = await one.leases.acquire("default", "root-1", LEASE);

    expect(next?.token).toBeGreaterThan(9);
  });

  it("sync refuses a lower token, another holder at the same token and a retired row; it keeps the marks", async () => {
    const { one } = world();
    const lease = { ...TREE, holderInstanceId: "a", token: 3, expiresAt: now, remaining: LEASE };
    await one.database.requestStop(TREE, InterruptMode.Immediate);

    expect(await one.database.syncClusterLease(lease)).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect(await one.database.syncClusterLease({ ...lease, token: 2 })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 3,
    });
    expect(await one.database.syncClusterLease({ ...lease, holderInstanceId: "b" })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 3,
    });
    expect(await one.database.stopOf(TREE)).toEqual({ mode: InterruptMode.Immediate });
    await one.database.endClusterLease(lease, { isRetired: true });
    expect(await one.database.syncClusterLease({ ...lease, token: 4 })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Retired,
    });
  });

  it("marks are the database's; the cluster only gets a push, and a push that fails rejects after the mark is set", async () => {
    const { one, two, cluster } = world();

    await one.leases.requestStop(TREE, InterruptMode.Immediate);
    expect(cluster.pushedMarksOf(TREE)?.stop).toEqual({ mode: InterruptMode.Immediate });

    cluster.isDown = true;
    await expect(two.leases.requestCancel(TREE)).rejects.toThrow("cluster is down");
    expect(await two.database.isCancelRequested(TREE)).toBe(true);
    expect(await two.leases.isCancelRequested(TREE)).toBe(true);
    expect((await two.leases.markedOf(TREE)).stop).toEqual({ mode: InterruptMode.Immediate });
  });

  it("#1552: a cancel bound to a hold the tree no longer has is refused by the database and pushes nothing; a taken one is pushed", async () => {
    const { one, cluster } = world();
    cluster.isDown = true;

    // never held: refused before the cluster is asked, so its outage cannot reject it
    expect(await one.leases.requestCancel(TREE, undefined, { expectedHoldEpoch: 1 })).toBe(false);
    expect(await one.database.isCancelRequested(TREE)).toBe(false);

    // a refused stop (returning false from the database) pushes nothing even while the cluster is down
    const refusingStop = new Proxy(one.database, {
      get(target, prop, receiver) {
        if (prop === "requestStop") return () => Promise.resolve(false);
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(
      await new ClusterExecutionLeaseRepository(
        cluster.coordinatorOf("a"),
        refusingStop,
      ).requestStop(TREE, InterruptMode.Immediate),
    ).toBe(false);

    cluster.isDown = false;
    await one.leases.raiseFrameworkHold(TREE, { reason: HoldReason.NoCompatibleBuild });
    expect(await one.leases.requestCancel(TREE, undefined, { expectedHoldEpoch: 1 })).toBe(true);
    expect(await one.database.isCancelRequested(TREE)).toBe(true);
  });

  it("framework holds are written to the database row with their transitions, pushed to the cluster, listed, latched and cleared", async () => {
    const { one, two, cluster, clock, database } = world();
    const holdTransition = {
      tenantId: "default",
      threadId: "t-1",
      toStatus: ThreadStatus.Held,
      trigger: StatusTrigger.Hold,
    };

    const hold = await one.leases.raiseFrameworkHold(
      TREE,
      { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-1" },
      holdTransition,
    );
    expect(hold).toEqual({
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "build-1",
      heldAt: now.getTime(),
      liftAt: null,
      holdEpoch: 1,
    });
    expect(cluster.pushedMarksOf(TREE)?.hold).toEqual(hold);

    expect(
      await two.leases.listFrameworkHolds({ limit: 10, reason: HoldReason.CheckpointUnreadable }),
    ).toEqual({
      items: [
        // #786: a raise is an action of the hold policy at once
        { tenantId: "default", rootExecutionId: "root-1", hold, nextActionAt: now.getTime() },
      ],
    });
    expect(
      await two.leases.listFrameworkHolds({ limit: 10, reason: HoldReason.NoCompatibleBuild }),
    ).toEqual({ items: [] });

    clock.value = new Date(now.getTime() + seconds(5));
    const latched = await two.leases.latchHoldLift(TREE);
    expect(latched).toEqual({ ...hold, liftAt: clock.value.getTime() });

    await one.leases.clearFrameworkHold(TREE, {
      tenantId: "default",
      threadId: "t-1",
      toStatus: ThreadStatus.Running,
      trigger: StatusTrigger.LiftHold,
    });
    expect((await two.leases.markedOf(TREE)).hold).toBeUndefined();
    expect(cluster.pushedMarksOf(TREE)?.hold).toBeUndefined();
    expect(
      memoryStatusLog(database.statusTransitions)
        .historyOf({ tenantId: "default", threadId: "t-1" })
        .map((row) => row.toStatus),
    ).toEqual([ThreadStatus.Held, ThreadStatus.Running]);

    cluster.isDown = true;
    const otherTree = { tenantId: "default", rootExecutionId: "root-2" };
    await expect(
      one.leases.raiseFrameworkHold(otherTree, { reason: HoldReason.RequiredInputMissing }),
    ).rejects.toThrow("cluster is down");
    expect((await one.database.markedOf(otherTree)).hold?.reason).toBe(
      HoldReason.RequiredInputMissing,
    );
    await expect(one.leases.clearFrameworkHold(otherTree)).rejects.toThrow("cluster is down");
    expect((await one.database.markedOf(otherTree)).hold).toBeUndefined();
  });

  it("erasure jobs, actor rewrites, scoped trees and erased marks run against the database row", async () => {
    const { one, two, clock } = world();
    await one.leases.claimExecutionId({
      executionId: "root-1",
      tenantId: "default",
      ownerId: "u-1",
      threadId: "t-1",
    });
    await one.leases.claimExecutionId({
      executionId: "root-2",
      tenantId: "default",
      ownerId: "u-1",
      threadId: "t-2",
    });

    const firstPage = await two.leases.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" },
      { limit: 1 },
    );
    expect(firstPage.items.map((item) => item.rootExecutionId)).toEqual(["root-1"]);
    expect(firstPage.next).toBe("root-1");
    const secondPage = await two.leases.treesOfScope(
      { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" },
      { after: firstPage.next, limit: 10 },
    );
    expect(secondPage.items.map((item) => item.rootExecutionId)).toEqual(["root-2"]);

    const actorJob = await one.leases.openErasure({
      jobId: "job-actor",
      selector: { kind: ErasureKind.Actor, tenantId: "default", lookupHash: "hash-a" },
      options: "{}",
      actor: {
        sealedActorId: "sealed-a",
        rewrites: [
          {
            lookupHash: "hash-a",
            pseudonym: "anon-a",
            anonymiseOrgId: true,
            keyChecks: ["kc-a"],
          },
        ],
      },
    });
    expect(actorJob.jobId).toBe("job-actor");
    expect(await two.leases.actorRewriteOf("default", ["hash-a"])).toEqual({
      lookupHash: "hash-a",
      pseudonym: "anon-a",
      anonymiseOrgId: true,
      keyChecks: ["kc-a"],
    });
    expect(await two.leases.actorRewriteOf("other", ["hash-a"])).toBeUndefined();
    expect(await two.leases.actorRewriteOf("default", ["other"])).toBeUndefined();

    const opened = await one.leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" },
      options: '{"mode":"full"}',
    });
    await one.leases.openErasure({
      jobId: "job-2",
      selector: { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-2" },
      options: "{}",
    });
    expect(await two.leases.erasureJobOf("job-1")).toEqual(opened);
    expect(await two.leases.erasureJobOf("missing")).toBeUndefined();
    expect(await two.leases.unfinishedErasures(1)).toHaveLength(1);
    expect((await two.leases.unfinishedErasures(10)).map((job) => job.jobId)).toEqual([
      "job-1",
      "job-2",
      "job-actor",
    ]);

    expect(await two.leases.cancelErasure("job-2")).toMatchObject({
      kind: "cancelled",
      job: { jobId: "job-2", status: ErasureStatus.Cancelled },
    });

    const claimed = await one.leases.claimErasure("job-1", seconds(10));
    if (claimed === undefined) throw new Error("job-1 should be claimed");
    expect(claimed.epoch).toBe(1);
    expect(await two.leases.claimErasure("job-1", seconds(10))).toBeUndefined();

    clock.value = new Date(now.getTime() + seconds(8));
    expect(
      await one.leases.saveErasureState(
        claimed,
        { status: ErasureStatus.Erasing, state: '{"step":1}' },
        seconds(30),
      ),
    ).toBe(true);
    clock.value = new Date(clock.value.getTime() + seconds(10));
    expect(
      await one.leases.saveErasureState(
        claimed,
        { status: ErasureStatus.Erasing, state: '{"step":2}' },
        seconds(30),
      ),
    ).toBe(true);
    expect(await two.leases.erasureJobOf("job-1")).toMatchObject({
      status: ErasureStatus.Erasing,
      state: '{"step":2}',
    });

    expect(await one.leases.markErased({ ...TREE, ownerId: "u-1", threadId: "t-1" })).toBe(true);
    expect(await two.leases.markErased({ ...TREE, ownerId: "u-1", threadId: "t-1" })).toBe(false);
    expect(
      (
        await two.leases.treesOfScope(
          { kind: ErasureKind.Owner, tenantId: "default", ownerId: "u-1" },
          { limit: 1 },
        )
      ).items[0]?.isErased,
    ).toBe(true);

    expect(await one.leases.finishErasure(claimed, '{"erased":1}')).toBe(true);
    expect(await two.leases.erasureJobOf("job-1")).toMatchObject({
      status: ErasureStatus.Completed,
      state: '{"erased":1}',
    });
  });
});

const clusters = new WeakMap<InMemoryDatabase, InMemoryCluster>();
const switches = new WeakMap<
  object,
  { cluster: InMemoryCluster; setDown(isDown: boolean): void }
>();

describe("#1321e: the cluster lease contract on the core's in-memory pair", () => {
  const base = inMemoryTarget<ClusterLeaseSet>((seam) => {
    const cluster = clusters.get(seam.database) ?? new InMemoryCluster(() => seam.clock.now());
    clusters.set(seam.database, cluster);
    const { leases, database, setDatabaseDown } = pairOf(
      seam.database,
      cluster,
      () => seam.clock.now(),
      seam.instanceId,
    );
    const set: ClusterLeaseSet = {
      cluster: leases,
      database,
      outage: {
        // the cluster is shared by both instances: its outage is the cluster's
        cluster: (isDown) => {
          cluster.isDown = isDown;
        },
        database: setDatabaseDown,
      },
      marksPublishedDuring: async (tree, act) => {
        const before = cluster.pushesOf(tree);
        await act();
        return cluster.pushesOf(tree) - before;
      },
    };
    switches.set(set, { cluster, setDown: setDatabaseDown });
    return set;
  });
  executionLeaseClusterContract({ ...base, name: "in-memory cluster double" });
});

describe("#1321e: SQLite's lease row mirrors a cluster lease", () => {
  const sqlite = () => {
    const path = temporarySqlitePath();
    const make = (id: string) =>
      new SqliteExecutionLeaseRepository(
        connectionTo(path),
        { now: () => new Date("2026-01-05T09:00:00.000Z") } as never,
        applicationOn(path, id),
      );
    return { one: make("a"), two: make("b") };
  };
  const lease = (token: number, holder = "a") => ({
    ...TREE,
    holderInstanceId: holder,
    token,
    expiresAt: new Date(0),
    remaining: LEASE,
  });

  it("a mirrored lease never expires; the fence checks of a row pass until a higher token is synced", async () => {
    const { one, two } = sqlite();

    await one.syncClusterLease(lease(1));

    expect(await two.mirroredLeaseOf(TREE)).toEqual({
      token: 1,
      holderInstanceId: "a",
      state: MirroredLeaseState.Held,
    });
    // another instance's own take sees it held, however far the clock went
    expect(await two.acquire("default", "root-1", LEASE)).toBeUndefined();
  });

  it("refuses a lower token, another holder at the token, a released token and a retired row; keeps the marks", async () => {
    const { one, two } = sqlite();
    await one.requestStop(TREE, InterruptMode.Immediate);
    await one.syncClusterLease(lease(3));

    expect(await two.syncClusterLease(lease(2))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Behind,
      rowToken: 3,
    });
    expect(await two.syncClusterLease(lease(3, "b"))).toMatchObject({
      outcome: ClusterLeaseSyncOutcome.Behind,
    });
    await one.endClusterLease(lease(3), { isRetired: false });
    expect(await two.mirroredLeaseOf(TREE)).toMatchObject({ state: MirroredLeaseState.Released });
    expect(await two.syncClusterLease(lease(3))).toMatchObject({
      outcome: ClusterLeaseSyncOutcome.Behind,
    });
    expect(await two.syncClusterLease(lease(4, "b"))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    await two.endClusterLease(lease(4, "b"), { isRetired: true });
    expect(await one.syncClusterLease(lease(5))).toEqual({
      outcome: ClusterLeaseSyncOutcome.Retired,
    });
    expect(await one.stopOf(TREE)).toEqual({ mode: InterruptMode.Immediate });
  });

  it("#1341c: a reclaim's mirror under an Immediate pause raises the fence to its token in the upsert; an AfterStep pause, an acquire's mirror and a reclaim after unpause leave it", async () => {
    const { one, two } = sqlite();
    await one.syncClusterLease(lease(1));
    await two.requestPause(TREE, { mode: InterruptMode.AfterStep });
    await one.syncClusterLease(lease(2), { isReclaim: true });
    expect((await two.pauseOf(TREE)).fencedThroughToken).toBeUndefined();

    await two.requestPause(TREE, { mode: InterruptMode.Immediate });
    expect(await one.syncClusterLease(lease(3), { isReclaim: true })).toEqual({
      outcome: ClusterLeaseSyncOutcome.Synced,
    });
    expect((await two.pauseOf(TREE)).fencedThroughToken).toBe(3);

    await one.endClusterLease(lease(3), { isRetired: false });
    await one.syncClusterLease(lease(4));
    expect((await two.pauseOf(TREE)).fencedThroughToken).toBe(3);
    await two.unpause(TREE);
    await one.syncClusterLease(lease(5), { isReclaim: true });
    expect((await two.pauseOf(TREE)).fencedThroughToken).toBe(3);
  });
});
