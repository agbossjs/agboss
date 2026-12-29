/**
 * #786 — split queues, further regressions:
 * 1. Retired child lease (`released = 3`) must never count as dead work, even when the child queue sees no leases
 *    (both SQLite and in-memory built-in stores).
 * 2. `accumulateBatch` keeps adding `queued` for remaining roots on a page after `runningExecutionIds` truncates.
 * 4. `childrenWait` asks the opposite backend only when this child queue has queued children waiting.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { childrenWait } from "../../src/app/remote/children-wait.js";
import { fairnessWiringOf } from "../../src/app/remote/queue-fairness-wiring.js";
import { clusterDemandOf } from "../../src/application/cluster-demand.js";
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
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { seedRoot } from "../../src/testing/contracts/split-queues-helpers.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** A child queue on another backend that sees NO leases — returns every running child ID. */
class BlindChildQueue extends InMemoryChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "blind-other" };
}

const openInMemory = () => {
  const clock = new VirtualClock(new Date(TEST_START));
  const storeClock = storeClockOf(clock);
  const app = applicationContextOf({
    name: "app",
    version: "1.0.0",
    instanceId: "inst-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });
  const db = new InMemoryDatabase();
  const childDb = new InMemoryDatabase();
  return {
    clock,
    stores: {
      leases: new InMemoryExecutionLeaseRepository(storeClock, app, db),
      records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db),
      pausedExecutions: new InMemoryPausedExecutionRepository(db),
      rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, app, db),
      childQueue: new BlindChildQueue(clock, app, childDb),
    },
    close: () => undefined,
  };
};

const openSqlite = () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-second-look-"));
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
  return {
    clock,
    stores: {
      leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
      records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
      pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
      rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
      childQueue: new BlindChildQueue(clock, app, childDb),
    },
    close: () => {
      conn.onDestroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

describe("#786 split queues: further regressions", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  for (const [label, open] of [
    ["in-memory", openInMemory],
    ["sqlite", openSqlite],
  ] as const) {
    it(`1 (${label}): retired child lease (released = 3) never counts as dead work when child queue sees no leases`, async () => {
      const { clock, stores, close } = open();
      cleanups.push(close);
      await seedRoot(stores, { runId: "r-ret", status: ExecutionRecordStatus.Running });
      await seedRoot(stores, { runId: "r-dead", status: ExecutionRecordStatus.Running });
      await stores.leases.acquire("default", "r-ret", seconds(60));
      await stores.leases.acquire("default", "r-dead", seconds(60));
      await stores.childQueue.saveIfAbsent(
        queuedChild("c-ret", {
          tenantId: "default",
          rootExecutionId: "r-ret",
          queuedAt: clock.now(),
        }),
      );
      await stores.childQueue.saveIfAbsent(
        queuedChild("c-dead", {
          tenantId: "default",
          rootExecutionId: "r-dead",
          queuedAt: clock.now(),
        }),
      );
      await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
      await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();

      // Retire c-ret in the lease store; let c-dead expire. BlindChildQueue sees neither and returns both IDs.
      const retLease = await stores.leases.acquire("default", "c-ret", seconds(60));
      expect(retLease).toBeDefined();
      if (retLease !== undefined) await stores.leases.retire(retLease);
      await stores.leases.acquire("default", "c-dead", seconds(5));
      await clock.advance(seconds(10));

      const demand = await clusterDemandOf({ ...stores, executionLeases: stores.leases, clock });
      expect(demand.unleasedRunningChildren).toBe(1);
    });
  }

  it("2: accumulateBatch keeps adding queued for remaining roots on a page after runningExecutionIds truncates", async () => {
    const { clock, stores, close } = openSqlite();
    cleanups.push(close);
    await seedRoot(stores, { runId: "r1", status: ExecutionRecordStatus.Running });
    await seedRoot(stores, { runId: "r2", status: ExecutionRecordStatus.Running });
    await stores.leases.acquire("default", "r1", seconds(60));
    await stores.leases.acquire("default", "r2", seconds(60));
    for (const id of ["c1", "c2", "c3"]) {
      await stores.childQueue.saveIfAbsent(
        queuedChild(id, { tenantId: "default", rootExecutionId: "r1", queuedAt: clock.now() }),
      );
      await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
    }
    await stores.childQueue.saveIfAbsent(
      queuedChild("c-q", { tenantId: "default", rootExecutionId: "r2", queuedAt: clock.now() }),
    );
    const origList = stores.childQueue.listDemandByRoot.bind(stores.childQueue);
    vi.spyOn(stores.childQueue, "listDemandByRoot").mockImplementation((query, page) =>
      origList(query, {
        limit: page.limit,
        ...(page.after === undefined ? {} : { after: page.after }),
      }),
    );
    const demand = await clusterDemandOf(
      { ...stores, executionLeases: stores.leases, clock },
      {},
      { childDemandPageSize: 10, childDemandMaxRunningIdsPerPage: 2 },
    );
    expect(demand.isTruncated).toBe(true);
    expect(demand.queuedChildren).toBe(1);
  });

  it("4: childrenWait does not call rootQueue.activeCountsByTenant when child queue is empty", async () => {
    const { clock, stores, close } = openSqlite();
    cleanups.push(close);
    const rootSpy = vi.spyOn(stores.rootQueue, "activeCountsByTenant");
    const fairness = fairnessWiringOf(
      { balancing: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 2 },
      {
        executionLeases: stores.leases,
        rootQueue: stores.rootQueue,
        childQueue: stores.childQueue,
        clock,
      },
    );
    expect(await childrenWait({ childQueue: stores.childQueue, fairness })).toBe(false);
    expect(rootSpy).not.toHaveBeenCalled();
  });
});
