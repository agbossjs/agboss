/**
 * #786, #1616: SQLite and in-memory implementations of the split-queue store methods:
 * `listDemandByRoot`, `filterChildDemandRoots`, `activeCountsByTenant`, `listActiveTenants`,
 * and `externalActiveByTenant` inside claims, `hasQueuedUnderCap`, and `TenantLeastInFlight`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { QueuedChildExecution } from "../../src/infrastructure/queued-child-execution.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds, usd } from "../../src/units/index.js";
import { openedSettings } from "../../src/storage/settings.js";
import { storeClockOf } from "../helpers/store-clock.js";

interface StoreBundle {
  readonly name: string;
  readonly clock: VirtualClock;
  readonly childQueue: InMemoryChildExecutionQueueRepository | SqliteChildExecutionQueueRepository;
  readonly rootQueue: InMemoryRootExecutionQueueRepository | SqliteRootExecutionQueueRepository;
  readonly records: InMemoryExecutionRecordRepository | SqliteExecutionRecordRepository;
  readonly leases: InMemoryExecutionLeaseRepository | SqliteExecutionLeaseRepository;
  readonly close: () => void;
}

const appOf = (clock: VirtualClock) =>
  applicationContextOf({
    name: "app",
    version: "1.0.0",
    instanceId: "inst-1",
    startedAt: clock.now(),
    profiles: ["test"],
  });

const makeInMemory = (): StoreBundle => {
  const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
  const storeClock = storeClockOf(clock);
  const app = appOf(clock);
  const db = new InMemoryDatabase();
  return {
    name: "in-memory",
    clock,
    childQueue: new InMemoryChildExecutionQueueRepository(clock, app, db),
    rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, app, db),
    records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db),
    leases: new InMemoryExecutionLeaseRepository(storeClock, app, db),
    close: () => undefined,
  };
};

const makeSqlite = (): StoreBundle => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-split-stores-"));
  const clock = new VirtualClock(new Date("2026-01-01T00:00:00Z"));
  const storeClock = storeClockOf(clock);
  const app = appOf(clock);
  const conn = new SqliteConnection(
    openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
  );
  return {
    name: "sqlite",
    clock,
    childQueue: new SqliteChildExecutionQueueRepository(conn, clock, app),
    rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
    records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
    leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
    close: () => {
      conn.onDestroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

const childOf = (
  overrides: Partial<QueuedChildExecution> & { tenantId: string; executionId: string },
): QueuedChildExecution => ({
  rootExecutionId: overrides.rootExecutionId ?? `root-${overrides.executionId}`,
  parentExecutionId: overrides.parentExecutionId ?? `root-${overrides.executionId}`,
  rootWorkflow: "wf",
  workflow: "child-wf",
  depth: 2,
  status: ExecutionRecordStatus.Queued,
  run: "{}",
  queuedAt: new Date("2026-01-01T00:00:00Z"),
  ...overrides,
});

const rootOf = (
  overrides: Partial<QueuedRootExecution> & { tenantId: string; executionId: string },
): QueuedRootExecution => ({
  threadId: `th-${overrides.executionId}`,
  workflow: "wf",
  start: "start",
  status: ExecutionRecordStatus.Queued,
  payload: "{}",
  tenantWeight: 1,
  queuedAt: new Date("2026-01-01T00:00:00Z"),
  ...overrides,
});

for (const make of [makeInMemory, makeSqlite]) {
  describe(`split-queue store methods (${make === makeInMemory ? "in-memory" : "sqlite"})`, () => {
    const cleanups: (() => void)[] = [];
    afterEach(() => {
      while (cleanups.length > 0) cleanups.pop()?.();
    });

    const open = (): StoreBundle => {
      const b = make();
      cleanups.push(b.close);
      return b;
    };

    it("listDemandByRoot pages deterministically by (tenantId, rootExecutionId) and filters buildId", async () => {
      const b = open();
      const base = b.clock.now().getTime();
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-b",
          executionId: "c1",
          rootExecutionId: "r2",
          buildId: "b1",
          queuedAt: new Date(base + 10),
        }),
      );
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-a",
          executionId: "c2",
          rootExecutionId: "r1",
          buildId: "b1",
          queuedAt: new Date(base + 5),
        }),
      );
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-a",
          executionId: "c3",
          rootExecutionId: "r1",
          buildId: "b1",
          queuedAt: new Date(base + 2),
        }),
      );
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-a",
          executionId: "c4",
          rootExecutionId: "r3",
          buildId: "b2",
          queuedAt: new Date(base + 1),
        }),
      );
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-c",
          executionId: "c5",
          rootExecutionId: "r1",
          buildId: "b1",
          queuedAt: new Date(base + 15),
        }),
      );
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t-d",
          executionId: "c6",
          rootExecutionId: "r1",
          buildId: "b1",
          queuedAt: new Date(base + 20),
        }),
      );

      const p1 = await b.childQueue.listDemandByRoot({ buildId: "b1" }, { limit: 2 });
      expect(p1.items).toEqual([
        {
          tenantId: "t-a",
          rootExecutionId: "r1",
          queued: 2,
          runningExecutionIds: [],
          oldestQueuedAt: new Date(base + 2),
        },
        {
          tenantId: "t-b",
          rootExecutionId: "r2",
          queued: 1,
          runningExecutionIds: [],
          oldestQueuedAt: new Date(base + 10),
        },
      ]);
      expect(p1.nextCursor).toBeDefined();

      const p2 = await b.childQueue.listDemandByRoot(
        { buildId: "b1" },
        { limit: 2, after: p1.nextCursor },
      );
      expect(p2.items).toEqual([
        {
          tenantId: "t-c",
          rootExecutionId: "r1",
          queued: 1,
          runningExecutionIds: [],
          oldestQueuedAt: new Date(base + 15),
        },
        {
          tenantId: "t-d",
          rootExecutionId: "r1",
          queued: 1,
          runningExecutionIds: [],
          oldestQueuedAt: new Date(base + 20),
        },
      ]);
      expect(p2.nextCursor).toBeUndefined();
    });

    it("filterChildDemandRoots evaluates erased, paused, held, wake-refused, workflows, and mirrored leases", async () => {
      const b = open();
      const mkRoot = async (
        tenantId: string,
        runId: string,
        bundle: string,
        status: ExecutionRecordStatus,
      ) => {
        const threadId = await b.records.createThread({
          tenantId,
          workflow: bundle,
          threadId: `th-${runId}`,
          rootExecutionId: runId,
        });
        await b.records.append({
          tenantId,
          threadId,
          runId,
          workflow: bundle,
          task: "test",
          replyWith: "",
          status,
          stopReason: "",
          route: [],
          steps: [],
          costUsd: usd(0),
          promptVersion: "1",
          modelVersion: "1",
          replayOf: null,
          configVersion: "1.0.0",
          configHash: "hash",
        });
      };

      await mkRoot("default", "ok", "order", ExecutionRecordStatus.Running);
      await mkRoot("default", "other-wf", "billing", ExecutionRecordStatus.Running);
      await mkRoot("default", "erased", "order", ExecutionRecordStatus.Running);
      await b.leases.markErased({ tenantId: "default", rootExecutionId: "erased" });
      await mkRoot("default", "paused", "order", ExecutionRecordStatus.Running);
      await b.leases.requestPause(
        { tenantId: "default", rootExecutionId: "paused" },
        { mode: InterruptMode.Immediate, reason: "test" },
      );
      await mkRoot("default", "refused", "order", ExecutionRecordStatus.Running);
      const version = await b.leases.wakeVersionOf({
        kind: WakeRefusalKind.Root,
        tenantId: "default",
        rowId: "refused",
      });
      expect(version).toBeDefined();
      await b.leases.refuseWake({
        kind: WakeRefusalKind.Root,
        tenantId: "default",
        rowId: "refused",
        rootExecutionId: "refused",
        application: "app",
        version: version ?? "0",
        reason: WakeRefusalReason.Failed,
        wait: { first: seconds(60), most: seconds(60) },
      });

      const states = await b.records.filterChildDemandRoots(
        [
          { tenantId: "default", rootExecutionId: "ok" },
          { tenantId: "default", rootExecutionId: "other-wf" },
          { tenantId: "default", rootExecutionId: "erased" },
          { tenantId: "default", rootExecutionId: "paused" },
          { tenantId: "default", rootExecutionId: "refused" },
          { tenantId: "default", rootExecutionId: "missing" },
        ],
        { workflows: ["order"] },
      );

      expect(states).toEqual([
        {
          tenantId: "default",
          rootExecutionId: "ok",
          acceptsQueuedChildren: true,
          isRunning: true,
        },
        {
          tenantId: "default",
          rootExecutionId: "other-wf",
          acceptsQueuedChildren: false,
          isRunning: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "erased",
          acceptsQueuedChildren: false,
          isRunning: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "paused",
          acceptsQueuedChildren: false,
          isRunning: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "refused",
          acceptsQueuedChildren: true,
          isRunning: false,
        },
        {
          tenantId: "default",
          rootExecutionId: "missing",
          acceptsQueuedChildren: false,
          isRunning: false,
        },
      ]);
    });

    it("activeCountsByTenant counts only own queue's non-waiting running rows", async () => {
      const b = open();
      await b.rootQueue.enqueue(rootOf({ tenantId: "t1", executionId: "r1" }));
      await b.rootQueue.enqueue(rootOf({ tenantId: "t2", executionId: "r2" }));
      await b.rootQueue.claimNextQueued();
      await b.rootQueue.claimNextQueued();
      await b.rootQueue.markWaitingForChildren("t2", "r2", true, 1);

      await b.childQueue.saveIfAbsent(childOf({ tenantId: "t3", executionId: "c1" }));
      await b.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();

      const rootCounts = await b.rootQueue.activeCountsByTenant();
      const childCounts = await b.childQueue.activeCountsByTenant();
      expect([...rootCounts.entries()]).toEqual([["t1", 1]]);
      expect([...childCounts.entries()]).toEqual([["t3", 1]]);
    });

    it("externalActiveByTenant is added inside claim, hasQueuedUnderCap, and TenantLeastInFlight", async () => {
      const b = open();
      await b.rootQueue.enqueue(rootOf({ tenantId: "t1", executionId: "r1" }));
      await b.rootQueue.enqueue(rootOf({ tenantId: "t2", executionId: "r2" }));

      const blocked = await b.rootQueue.hasQueuedUnderCap({
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 1,
        externalActiveByTenant: new Map([
          ["t1", 1],
          ["t2", 1],
        ]),
      });
      expect(blocked).toBe(false);

      const picked = await b.rootQueue.claimNextQueued(undefined, undefined, {
        strategy: QueueBalancingStrategy.TenantLeastInFlight,
        externalActiveByTenant: new Map([["t1", 2]]),
      });
      expect(picked?.tenantId).toBe("t2");

      // Isolated child queue path honors externalActiveByTenant too
      await b.childQueue.saveIfAbsent(
        childOf({
          tenantId: "t1",
          executionId: "iso-1",
          placement: ChildPlacement.IsolatedWorker,
        }),
      );
      const isoBlocked = await b.childQueue.findQueuedIsolatedWorkerChildren(10, undefined, {
        strategy: QueueBalancingStrategy.TenantRoundRobin,
        maxConcurrentPerTenant: 1,
        externalActiveByTenant: new Map([["t1", 1]]),
      });
      expect(isoBlocked).toEqual([]);
    });

    it("listActiveTenants returns sorted distinct open tenants paged by cursor", async () => {
      const b = open();
      for (const [t, id] of [
        ["t-c", "1"],
        ["t-a", "2"],
        ["t-b", "3"],
        ["t-a", "4"],
        ["t-e", "5"],
        ["t-d", "6"],
      ] as const) {
        await b.rootQueue.enqueue(rootOf({ tenantId: t, executionId: `r-${id}` }));
      }
      const p1 = await b.rootQueue.listActiveTenants({ limit: 2 });
      expect(p1).toEqual({ items: ["t-a", "t-b"], nextCursor: "t-b" });
      const p2 = await b.rootQueue.listActiveTenants({ limit: 2, after: p1.nextCursor });
      expect(p2).toEqual({ items: ["t-c", "t-d"], nextCursor: "t-d" });
      const p3 = await b.rootQueue.listActiveTenants({ limit: 2, after: p2.nextCursor });
      expect(p3).toEqual({ items: ["t-e"] });
    });
  });
}
