/**
 * #786 — split queues, regressions:
 * - Coordinator #1 & #2: child lease liveness (`runningExecutionIds` + `isRunning`), `live root + dead child`,
 *   `dead root + live child`, `both dead`, mirrored leases elsewhere, and `maxRunningIds` truncation.
 * - Review High #1: build-scoped `root`/`ending` and `queued-child` refusals on split backends.
 * - Review High #2: `childrenWait` catches opposite-backend errors and avoids extra queries on empty queues.
 * - Review High #3: `activeCountsByTenant({ areLeasesElsewhere: true })` retains running rows without local leases.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { childrenWait } from "../../src/app/remote/children-wait.js";
import { fairnessWiringOf } from "../../src/app/remote/queue-fairness-wiring.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { clusterDemandOf } from "../../src/application/cluster-demand.js";
import { CLUSTER_LEASE_EXPIRY } from "../../src/infrastructure/cluster-lease-types.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import {
  InMemoryExecutionLeaseRepository,
  type StoreDescriptor,
} from "../../src/infrastructure/execution-lease.repository.js";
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
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { seedRoot } from "../../src/testing/contracts/split-queues-helpers.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

class OtherBackendChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

const openSplit = () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-review014-"));
  const clock = new VirtualClock(new Date(TEST_START));
  const storeClock = storeClockOf(clock);
  const app = applicationContextOf({
    name: "app",
    version: "1.0.0",
    instanceId: "inst-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const conn = new SqliteConnection(
    openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
  );
  const childDb = new InMemoryDatabase();
  const stores = {
    leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
    records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
    pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
    rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
    childQueue: new OtherBackendChildQueue(clock, app, childDb),
  };
  const close = (): void => {
    conn.onDestroy();
    rmSync(dir, { recursive: true, force: true });
  };
  return { clock, conn, childDb, stores, close };
};

describe("#786 split queues: regressions", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("coordinator #1/#2: live root + dead child = 1 child; dead root + live child = 0 children / 1 root; both dead = 1/1", async () => {
    const { clock, stores, close } = openSplit();
    cleanups.push(close);
    for (const id of ["r-lr-dc", "r-dr-lc", "r-both"]) {
      await seedRoot(stores, { runId: id, status: ExecutionRecordStatus.Running });
      await stores.childQueue.saveIfAbsent(
        queuedChild(`c-${id}`, { tenantId: "default", rootExecutionId: id, queuedAt: clock.now() }),
      );
      await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
    }
    // Live root + dead child
    await stores.leases.acquire("default", "r-lr-dc", seconds(60));
    await stores.leases.acquire("default", "c-r-lr-dc", seconds(5));
    // Dead root + live child
    await stores.leases.acquire("default", "r-dr-lc", seconds(5));
    await stores.leases.acquire("default", "c-r-dr-lc", seconds(60));
    // Both dead
    await stores.leases.acquire("default", "r-both", seconds(5));
    await stores.leases.acquire("default", "c-r-both", seconds(5));

    await clock.advance(seconds(10));
    const demand = await clusterDemandOf({ ...stores, executionLeases: stores.leases, clock });
    expect(demand.unleasedRunningRoots).toBe(2);
    expect(demand.unleasedRunningChildren).toBe(2);
  });

  it("coordinator #2: listDemandByRoot returns runningExecutionIds and caps per page with isTruncated", async () => {
    const { clock, stores, close } = openSplit();
    cleanups.push(close);
    for (const id of ["c1", "c2", "c3"]) {
      await stores.childQueue.saveIfAbsent(
        queuedChild(id, { tenantId: "default", rootExecutionId: "r1", queuedAt: clock.now() }),
      );
      await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
    }
    const page = await stores.childQueue.listDemandByRoot({}, { limit: 10, maxRunningIds: 2 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.runningExecutionIds).toHaveLength(2);
    expect(page.isTruncated).toBe(true);
    const demand = await clusterDemandOf(
      { ...stores, executionLeases: stores.leases, clock },
      {},
      { childDemandMaxRunningIdsPerPage: 2 },
    );
    expect(demand.isTruncated).toBe(true);
    expect(demand.totalWakeDemand).toBeGreaterThanOrEqual(1);
  });

  it("coordinator #2: mirrored child lease is returned in runningExecutionIds and checked against cluster", async () => {
    const { clock, conn, stores, close } = openSplit();
    cleanups.push(close);
    const sqlChildren = new SqliteChildExecutionQueueRepository(
      conn,
      clock,
      applicationContextOf({
        name: "app",
        version: "1.0.0",
        instanceId: "inst-1",
        startedAt: clock.now(),
        profiles: ["test"],
      }),
    );
    await sqlChildren.saveIfAbsent(
      queuedChild("c-mir", { tenantId: "default", rootExecutionId: "r1", queuedAt: clock.now() }),
    );
    await sqlChildren.claimFirstByStatusQueuedOrderByDepthDesc();
    conn.database
      .prepare(
        `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released, yielded)
         VALUES ('default', 'c-mir', 'inst-1', 1, ?, 0, 0)`,
      )
      .run(CLUSTER_LEASE_EXPIRY.getTime());
    const page = await sqlChildren.listDemandByRoot({}, { limit: 10 });
    expect(page.items[0]?.runningExecutionIds).toEqual(["c-mir"]);
  });

  it("high #1: build-scoped root refusal hides running children (not queued) and queued-child refusal hides queued demand on split backends", async () => {
    const { clock, conn, stores, close } = openSplit();
    cleanups.push(close);
    await seedRoot(stores, { runId: "r-refused", status: ExecutionRecordStatus.Running });
    await stores.childQueue.saveIfAbsent(
      queuedChild("c-root", {
        tenantId: "default",
        rootExecutionId: "r-refused",
        buildId: "b1",
        queuedAt: clock.now(),
      }),
    );
    await stores.records.builds.registerBuild({
      application: "app",
      buildId: "b1",
      snapshotHash: "s1",
      snapshotFormatVersion: 1,
      payload: "{}",
      workflowConfigs: {},
    });
    const seq = await stores.records.builds.buildSequenceOf("app", "b1");
    await stores.leases.refuseWake({
      kind: WakeRefusalKind.Root,
      tenantId: "default",
      rowId: "r-refused",
      rootExecutionId: "r-refused",
      application: "app",
      build: { buildId: "b1", buildSequence: seq ?? 1 },
      version: "0",
      reason: WakeRefusalReason.Failed,
      wait: { first: seconds(60), most: seconds(60) },
    });
    const states = await stores.records.filterChildDemandRoots(
      [{ tenantId: "default", rootExecutionId: "r-refused" }],
      { buildId: "b1" },
    );
    expect(states[0]).toEqual({
      tenantId: "default",
      rootExecutionId: "r-refused",
      acceptsQueuedChildren: true,
      isRunning: false,
    });

    // Queued-child refusal on SQLite listDemandByRoot
    const sqlChild = new SqliteChildExecutionQueueRepository(
      conn,
      clock,
      applicationContextOf({
        name: "app",
        version: "1.0.0",
        instanceId: "inst-1",
        startedAt: clock.now(),
        profiles: ["test"],
      }),
    );
    await sqlChild.saveIfAbsent(
      queuedChild("c-qref", {
        tenantId: "default",
        rootExecutionId: "r-qref",
        buildId: "b1",
        queuedAt: clock.now(),
      }),
    );
    const cv = await stores.leases.wakeVersionOf({
      kind: WakeRefusalKind.QueuedChild,
      tenantId: "default",
      rowId: "c-qref",
    });
    await stores.leases.refuseWake({
      kind: WakeRefusalKind.QueuedChild,
      tenantId: "default",
      rowId: "c-qref",
      rootExecutionId: "r-qref",
      application: "app",
      build: { buildId: "b1", buildSequence: seq ?? 1 },
      version: cv ?? "0",
      reason: WakeRefusalReason.Failed,
      wait: { first: seconds(60), most: seconds(60) },
    });
    const page = await sqlChild.listDemandByRoot({ buildId: "b1" }, { limit: 10 });
    expect(page.items).toEqual([]);
  });

  it("high #2: childrenWait returns false on opposite-backend error and skips cross-backend query when queue empty", async () => {
    const { clock, stores, close } = openSplit();
    cleanups.push(close);
    const rootSpy = vi
      .spyOn(stores.rootQueue, "activeCountsByTenant")
      .mockRejectedValueOnce(new Error("root backend down"));
    const fairness = fairnessWiringOf(
      { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 2 },
      {
        executionLeases: stores.leases,
        rootQueue: stores.rootQueue,
        childQueue: stores.childQueue,
        clock,
      },
    );
    // Empty child queue skips opposite-backend query completely.
    await expect(childrenWait({ childQueue: stores.childQueue, fairness })).resolves.toBe(false);
    expect(rootSpy).not.toHaveBeenCalled();

    // Non-empty child queue catches opposite-backend error and returns false.
    await stores.childQueue.saveIfAbsent(
      queuedChild("c-err", { tenantId: "t1", rootExecutionId: "r-err", queuedAt: clock.now() }),
    );
    await expect(childrenWait({ childQueue: stores.childQueue, fairness })).resolves.toBe(false);
    expect(rootSpy).toHaveBeenCalledTimes(1);

    rootSpy.mockClear();
    rootSpy.mockResolvedValue(new Map());
    await fairness.skippedWhileWaiting("child", stores.childQueue);
    await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
    rootSpy.mockClear();
    await fairness.skippedWhileWaiting("child", stores.childQueue);
    expect(rootSpy).not.toHaveBeenCalled();
  });

  it("high #3: activeCountsByTenant({ areLeasesElsewhere: true }) retains running rows without local leases past EXECUTION_LEASE", async () => {
    const { clock, conn, childDb, close } = openSplit();
    cleanups.push(close);
    const app = applicationContextOf({
      name: "app",
      version: "1.0.0",
      instanceId: "inst-1",
      startedAt: clock.now(),
      profiles: ["test"],
    });
    const memChild = new InMemoryChildExecutionQueueRepository(clock, app, childDb);
    const sqlChild = new SqliteChildExecutionQueueRepository(conn, clock, app);
    await memChild.saveIfAbsent(
      queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
    );
    await memChild.claimFirstByStatusQueuedOrderByDepthDesc();
    await sqlChild.saveIfAbsent(
      queuedChild("c1", { tenantId: "t1", rootExecutionId: "r1", queuedAt: clock.now() }),
    );
    await sqlChild.claimFirstByStatusQueuedOrderByDepthDesc();
    await clock.advance(EXECUTION_LEASE);
    await clock.advance(seconds(5));

    expect(await memChild.activeCountsByTenant({ areLeasesElsewhere: true })).toEqual(
      new Map([["t1", 1]]),
    );
    expect(await sqlChild.activeCountsByTenant({ areLeasesElsewhere: true })).toEqual(
      new Map([["t1", 1]]),
    );
    expect(await memChild.activeCountsByTenant()).toEqual(new Map());
    expect(await sqlChild.activeCountsByTenant()).toEqual(new Map());
  });
});
