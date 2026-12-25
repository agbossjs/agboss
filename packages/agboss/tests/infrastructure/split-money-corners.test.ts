/**
 * #786 — split queues with budgets and money, corner cases:
 * 1. `QueueFairnessWiring.claimFor` must use each queue's own `rootLeasesElsewhere` / `childLeasesElsewhere`
 *    instead of the global `leasesElsewhere` flag, so a crashed unleased row on the lease-colocated queue
 *    drops out after `EXECUTION_LEASE` and both queues agree on active counts.
 * 2. `externalActiveByTenant` parity across in-memory and SQLite for non-finite / negative values.
 * 3. Shadow, parked, paused, withdrawn, lease-ended, and takeover parity across in-memory and SQLite.
 * 4. Child completion / requeue / takeover frees its active slot and fair charge exactly once.
 * 5. Paged `listDemandByRoot` and `listActiveTenants` when rows change between pages.
 * 6. Spec-check probe: `WakeRefusalKind.Root` with a queued child (single-backend and split-backend agree).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { fairnessWiringOf } from "../../src/app/remote/queue-fairness-wiring.js";
import { childDemandByRoot } from "../../src/application/child-demand-paged.js";
import { clusterDemandOf } from "../../src/application/cluster-demand.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import type { StoreDescriptor } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { unionActiveTenants } from "../../src/metrics/active-tenants-union.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import {
  makeLog,
  readActiveTenantsGauge,
  seedRoot,
} from "../../src/testing/contracts/split-queues-helpers.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

class OtherChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

class OtherRootQueue extends InMemoryRootExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

const makeApp = (clock: VirtualClock, instanceId = "inst-1") =>
  applicationContextOf({
    name: "app",
    version: "1.0.0",
    instanceId,
    startedAt: clock.now(),
    profiles: ["test"],
  });

const openMemory = () => {
  const clock = new VirtualClock(new Date(TEST_START));
  const storeClock = storeClockOf(clock);
  const app = makeApp(clock);
  const db = new InMemoryDatabase();
  return {
    clock,
    db,
    app,
    stores: {
      leases: new InMemoryExecutionLeaseRepository(storeClock, app, db),
      records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db),
      pausedExecutions: new InMemoryPausedExecutionRepository(db),
      rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, app, db),
      childQueue: new InMemoryChildExecutionQueueRepository(clock, app, db),
    },
    close: () => undefined,
  };
};

const openSqlite = () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-split-money-"));
  const clock = new VirtualClock(new Date(TEST_START));
  const storeClock = storeClockOf(clock);
  const app = makeApp(clock);
  const conn = new SqliteConnection(
    openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
  );
  return {
    clock,
    conn,
    app,
    stores: {
      leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
      records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
      pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
      rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
      childQueue: new SqliteChildExecutionQueueRepository(conn, clock, app),
    },
    close: () => {
      conn.onDestroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

describe("#786 split queues with money", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("claimFor uses each queue's own lease colocation instead of global leasesElsewhere (root local, child remote)", async () => {
    const sql = openSqlite();
    cleanups.push(sql.close);
    const childDb = new InMemoryDatabase();
    const remoteChildren = new OtherChildQueue(sql.clock, sql.app, childDb);

    await sql.stores.rootQueue.enqueue(
      queuedRoot("r1", { tenantId: "t1", queuedAt: sql.clock.now() }),
    );
    await sql.stores.rootQueue.enqueue(
      queuedRoot("r2", { tenantId: "t1", queuedAt: sql.clock.now() }),
    );
    const fairness = fairnessWiringOf(
      { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 1 },
      {
        executionLeases: sql.stores.leases,
        rootQueue: sql.stores.rootQueue,
        childQueue: remoteChildren,
        clock: sql.clock,
      },
    );

    const first = await fairness.claimed("root", (f) =>
      sql.stores.rootQueue.claimNextQueued(undefined, undefined, f),
    );
    expect(first?.executionId).toBe("r1");
    // Simulate crash before acquiring lease row, then pass EXECUTION_LEASE.
    await sql.clock.advance(EXECUTION_LEASE);
    await sql.clock.advance(seconds(1));

    const rootAsk = await fairness.claimFor("root");
    const childAsk = await fairness.claimFor("child");
    expect(rootAsk?.areLeasesElsewhere).toBeUndefined();
    expect(childAsk?.externalActiveByTenant?.get("t1")).toBeUndefined();
    // Root queue must not stay blocked forever on a crashed unleased root past EXECUTION_LEASE.
    const second = await fairness.claimed("root", (f) =>
      sql.stores.rootQueue.claimNextQueued(undefined, undefined, f),
    );
    expect(second?.executionId).toBe("r2");
  });

  it("claimFor uses each queue's own lease colocation instead of global leasesElsewhere (root remote, child local)", async () => {
    const sql = openSqlite();
    cleanups.push(sql.close);
    const rootDb = new InMemoryDatabase();
    const remoteRoots = new OtherRootQueue(storeClockOf(sql.clock), sql.app, rootDb);

    await sql.stores.childQueue.saveIfAbsent(
      queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: sql.clock.now() }),
    );
    await sql.stores.childQueue.saveIfAbsent(
      queuedChild("c2", { tenantId: "t1", rootExecutionId: "r1", queuedAt: sql.clock.now() }),
    );
    const fairness = fairnessWiringOf(
      { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 1 },
      {
        executionLeases: sql.stores.leases,
        rootQueue: remoteRoots,
        childQueue: sql.stores.childQueue,
        clock: sql.clock,
      },
    );

    const first = await fairness.claimed("child", (f) =>
      sql.stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, f),
    );
    expect(first?.executionId).toBe("c1");
    await sql.clock.advance(EXECUTION_LEASE);
    await sql.clock.advance(seconds(1));

    const childAsk = await fairness.claimFor("child");
    expect(childAsk?.areLeasesElsewhere).toBeUndefined();
    const second = await fairness.claimed("child", (f) =>
      sql.stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, f),
    );
    expect(second?.executionId).toBe("c2");
  });

  it("in-memory and SQLite agree when externalActiveByTenant contains NaN, Infinity, or negative counts", async () => {
    const mem = openMemory();
    const sql = openSqlite();
    cleanups.push(mem.close, sql.close);

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -3]) {
      const fairness = {
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 1,
        externalActiveByTenant: new Map([["t1", bad]]),
      };
      await mem.stores.rootQueue.enqueue(
        queuedRoot(`r-${String(bad)}`, { tenantId: "t1", queuedAt: mem.clock.now() }),
      );
      await sql.stores.rootQueue.enqueue(
        queuedRoot(`r-${String(bad)}`, { tenantId: "t1", queuedAt: sql.clock.now() }),
      );
      const memHas = await mem.stores.rootQueue.hasQueuedUnderCap(fairness);
      const sqlHas = await sql.stores.rootQueue.hasQueuedUnderCap(fairness);
      expect(memHas).toBe(sqlHas);
      expect(memHas).toBe(true);
    }
  });

  it("in-memory and SQLite give identical counts for shadow, parked, paused, withdrawn, and lease-ended rows", async () => {
    const run = async (world: ReturnType<typeof openMemory> | ReturnType<typeof openSqlite>) => {
      const { clock, stores } = world;
      // 1. Live root queued (t-live)
      await stores.rootQueue.enqueue(
        queuedRoot("r-live", { tenantId: "t-live", queuedAt: clock.now() }),
      );
      // 2. Shadow root queued (t-shadow)
      await stores.rootQueue.enqueue(
        queuedRoot("r-shadow", {
          tenantId: "t-shadow",
          isShadowDryRun: true,
          queuedAt: clock.now(),
        }),
      );
      // 3. Parked root (t-parked)
      await stores.rootQueue.enqueue(
        queuedRoot("r-parked", { tenantId: "t-parked", queuedAt: clock.now() }),
      );
      await stores.rootQueue.parkByTenantIdAndExecutionId("t-parked", "r-parked");
      // 4. Resumed paused root with live lease (t-paused-live) vs dead lease (t-paused-dead)
      for (const t of ["t-paused-live", "t-paused-dead"]) {
        const id = `r-${t}`;
        await stores.rootQueue.enqueue(queuedRoot(id, { tenantId: t, queuedAt: clock.now() }));
        await stores.rootQueue.claimNextQueued();
        await stores.rootQueue.completeByTenantIdAndExecutionId(
          t,
          id,
          ExecutionRecordStatus.Paused,
        );
      }
      await stores.leases.acquire("t-paused-live", "r-t-paused-live", seconds(60));
      await stores.leases.acquire("t-paused-dead", "r-t-paused-dead", seconds(5));
      // 5. Withdrawn child (t-withdrawn)
      await stores.childQueue.saveIfAbsent(
        queuedChild("c-withdrawn", {
          tenantId: "t-withdrawn",
          rootExecutionId: "r-w",
          queuedAt: clock.now(),
        }),
      );
      await stores.childQueue.withdrawByTenantIdAndExecutionIdIfQueued(
        "t-withdrawn",
        "c-withdrawn",
      );
      // 6. Running shadow root (t-shadow-run)
      await stores.rootQueue.enqueue(
        queuedRoot("r-shadow-run", {
          tenantId: "t-shadow-run",
          isShadowDryRun: true,
          queuedAt: clock.now(),
        }),
      );
      await stores.rootQueue.claimNextQueued(undefined, undefined, {
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 0,
      });
      await clock.advance(seconds(10));

      return {
        status: await stores.rootQueue.countByStatus(),
        rootActive: [...(await stores.rootQueue.activeCountsByTenant()).entries()],
        childActive: [...(await stores.childQueue.activeCountsByTenant()).entries()],
        rootTenants: await stores.rootQueue.listActiveTenants({ limit: 50 }),
        childTenants: await stores.childQueue.listActiveTenants({ limit: 50 }),
        activeCount: await stores.rootQueue.countActiveTenants(),
        demand: await clusterDemandOf({ ...stores, executionLeases: stores.leases, clock }),
      };
    };

    const mem = openMemory();
    const sql = openSqlite();
    cleanups.push(mem.close, sql.close);
    expect(await run(mem)).toEqual(await run(sql));
  });

  it("child completion and requeue after takeover free slot and charge exactly once on both stores", async () => {
    const run = async (world: ReturnType<typeof openMemory> | ReturnType<typeof openSqlite>) => {
      const { clock, stores } = world;
      const fairness = {
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 1,
      };
      await stores.childQueue.saveIfAbsent(
        queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
      );
      const claim1 = await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(
        undefined,
        fairness,
      );
      expect(claim1?.executionId).toBe("c1");
      await clock.advance(seconds(1));
      // Stale requeue fails after claim1 is requeued and re-claimed by takeover (claim2).
      expect(
        await stores.childQueue.requeueIfClaimed(
          "t1",
          "c1",
          claim1?.claimedAt ?? clock.now(),
          clock.now(),
        ),
      ).toBe(true);
      await clock.advance(seconds(1));
      const claim2 = await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(
        undefined,
        fairness,
      );
      expect(claim2?.claimedAt?.getTime()).not.toBe(claim1?.claimedAt?.getTime());
      // Old holder tries to requeue and complete: both must be rejected and leave claim2 active.
      expect(
        await stores.childQueue.requeueIfClaimed(
          "t1",
          "c1",
          claim1?.claimedAt ?? clock.now(),
          clock.now(),
        ),
      ).toBe(false);
      expect(await stores.childQueue.activeCountsByTenant()).toEqual(new Map([["t1", 1]]));
      // New holder completes twice: second call returns false, slot is 0.
      expect(
        await stores.childQueue.completeByTenantIdAndExecutionId("t1", "c1", {
          status: ExecutionRecordStatus.Answered,
        }),
      ).toBe(true);
      expect(
        await stores.childQueue.completeByTenantIdAndExecutionId("t1", "c1", {
          status: ExecutionRecordStatus.Answered,
        }),
      ).toBe(false);
      expect(await stores.childQueue.activeCountsByTenant()).toEqual(new Map());
    };

    const mem = openMemory();
    const sql = openSqlite();
    cleanups.push(mem.close, sql.close);
    await run(mem);
    await run(sql);
  });

  it("paged listDemandByRoot and unionActiveTenants survive deletions and insertions between pages", async () => {
    const sql = openSqlite();
    cleanups.push(sql.close);
    const childDb = new InMemoryDatabase();
    const otherChildren = new OtherChildQueue(sql.clock, sql.app, childDb);

    for (const id of ["r1", "r2", "r3", "r4"]) {
      await seedRoot(sql.stores, { tenantId: "t1", runId: id });
      await otherChildren.saveIfAbsent(
        queuedChild(`c-${id}`, { tenantId: "t1", rootExecutionId: id, queuedAt: sql.clock.now() }),
      );
    }

    let calls = 0;
    const origList = otherChildren.listDemandByRoot.bind(otherChildren);
    otherChildren.listDemandByRoot = async (query, page) => {
      const res = await origList(query, page);
      calls += 1;
      if (calls === 1) {
        // Delete r2 (the cursor row) and add r5 after it between page 1 and page 2.
        await otherChildren.deleteAllByTenantIdAndRootExecutionId("t1", "r2");
        await seedRoot(sql.stores, { tenantId: "t1", runId: "r5" });
        await otherChildren.saveIfAbsent(
          queuedChild("c-r5", {
            tenantId: "t1",
            rootExecutionId: "r5",
            queuedAt: sql.clock.now(),
          }),
        );
      }
      return res;
    };

    const demand = await childDemandByRoot(
      {
        childQueue: otherChildren,
        records: sql.stores.records,
        executionLeases: sql.stores.leases,
      },
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );
    // Page 1 saw r1, r2; page 2 continues past deleted cursor r2 and sees r3, r4, r5.
    expect(demand.queued).toBe(5);
    expect(demand.isTruncated).toBe(false);

    // Union active tenants handles cursor row disappearing between pages without duplicating/dropping later tenants.
    for (const t of ["a", "b", "c", "d"])
      await sql.stores.rootQueue.enqueue(
        queuedRoot(`rt-${t}`, { tenantId: t, queuedAt: sql.clock.now() }),
      );
    let rCalls = 0;
    const origTenants = sql.stores.rootQueue.listActiveTenants.bind(sql.stores.rootQueue);
    const wrappedRoots = Object.create(sql.stores.rootQueue) as typeof sql.stores.rootQueue;
    wrappedRoots.listActiveTenants = async (page) => {
      const res = await origTenants(page);
      rCalls += 1;
      if (rCalls === 1) {
        await sql.stores.rootQueue.claimNextQueued(); // tenant a
        await sql.stores.rootQueue.claimNextQueued(); // tenant b
        await sql.stores.rootQueue.completeByTenantIdAndExecutionId(
          "b",
          "rt-b",
          ExecutionRecordStatus.Answered,
        );
        await sql.stores.rootQueue.enqueue(
          queuedRoot("rt-e", { tenantId: "e", queuedAt: sql.clock.now() }),
        );
      }
      return res;
    };
    const union = await unionActiveTenants(wrappedRoots, otherChildren, {
      pageSize: 2,
      maxTenants: 10,
    });
    // a, b from page 1 + c, d, e from page 2 + t1 from children = 6
    expect(union).toEqual({ count: 6, isTruncated: false });

    // Confirm rootGaugesOf agrees on a split deployment with no mutation: a, c, d, e (roots) + t1 (children) = 5.
    const gauge = await readActiveTenantsGauge(
      sql.stores.rootQueue,
      otherChildren,
      sql.clock,
      makeLog().log,
    );
    expect(gauge).toBe(5);
  });

  it("spec-check: WakeRefusalKind.Root does not hide queued child on either single or split backends", async () => {
    const sql = openSqlite();
    cleanups.push(sql.close);
    const childDb = new InMemoryDatabase();
    const otherChildren = new OtherChildQueue(sql.clock, sql.app, childDb);

    await seedRoot(sql.stores, { runId: "r-ref" });
    await sql.stores.childQueue.saveIfAbsent(
      queuedChild("c-single", {
        tenantId: "default",
        rootExecutionId: "r-ref",
        queuedAt: sql.clock.now(),
      }),
    );
    await otherChildren.saveIfAbsent(
      queuedChild("c-split", {
        tenantId: "default",
        rootExecutionId: "r-ref",
        queuedAt: sql.clock.now(),
      }),
    );
    await sql.stores.leases.requestPause(
      { tenantId: "default", rootExecutionId: "r-ref" },
      { mode: InterruptMode.Immediate, reason: "op" },
    );
    await sql.stores.leases.unpause({ tenantId: "default", rootExecutionId: "r-ref" });
    await sql.stores.leases.refuseWake({
      kind: WakeRefusalKind.Root,
      tenantId: "default",
      rowId: "r-ref",
      rootExecutionId: "r-ref",
      application: "app",
      version: "0",
      reason: WakeRefusalReason.Failed,
      wait: { first: seconds(60), most: seconds(60) },
    });

    const single = await clusterDemandOf({
      ...sql.stores,
      executionLeases: sql.stores.leases,
      clock: sql.clock,
    });
    const split = await clusterDemandOf({
      ...sql.stores,
      childQueue: otherChildren,
      executionLeases: sql.stores.leases,
      clock: sql.clock,
    });
    // Decided (spec-014-fyi-split-wake-refusal.md): a `root` refusal hides running children, never queued ones.
    expect(single.queuedChildren).toBe(1);
    expect(split.queuedChildren).toBe(1);
  });
});
