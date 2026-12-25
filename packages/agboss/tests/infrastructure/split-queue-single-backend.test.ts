/**
 * #786, #1616: single-backend deployments must behave identically to before with zero extra queries:
 * `listDemandByRoot`, `filterChildDemandRoots`, `activeCountsByTenant`, and `listActiveTenants` are never called.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AggregationTemporality,
  MeterProvider,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { describe, expect, it, vi } from "vitest";
import { fairnessWiringOf } from "../../src/app/remote/queue-fairness-wiring.js";
import { clusterDemandOf } from "../../src/application/cluster-demand.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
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
import { rootGaugesOf } from "../../src/metrics/root-queue-gauges.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { storeClockOf } from "../helpers/store-clock.js";

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

async function verifyZeroExtraCalls(
  stores: {
    readonly leases: InMemoryExecutionLeaseRepository | SqliteExecutionLeaseRepository;
    readonly records: InMemoryExecutionRecordRepository | SqliteExecutionRecordRepository;
    readonly pausedExecutions: InMemoryPausedExecutionRepository | SqlitePausedExecutionRepository;
    readonly rootQueue: InMemoryRootExecutionQueueRepository | SqliteRootExecutionQueueRepository;
    readonly childQueue:
      InMemoryChildExecutionQueueRepository | SqliteChildExecutionQueueRepository;
  },
  clock: VirtualClock,
) {
  const listDemandSpy = vi.spyOn(stores.childQueue, "listDemandByRoot");
  const filterRootsSpy = vi.spyOn(stores.records, "filterChildDemandRoots");
  const rootActiveSpy = vi.spyOn(stores.rootQueue, "activeCountsByTenant");
  const childActiveSpy = vi.spyOn(stores.childQueue, "activeCountsByTenant");
  const rootTenantsSpy = vi.spyOn(stores.rootQueue, "listActiveTenants");
  const childTenantsSpy = vi.spyOn(stores.childQueue, "listActiveTenants");

  // 1. Demand read
  await clusterDemandOf({ ...stores, executionLeases: stores.leases, clock });

  // 2. Fair claims + hasQueuedUnderCap
  await stores.rootQueue.enqueue(queuedRoot("r1", { tenantId: "t1", queuedAt: clock.now() }));
  const fairness = fairnessWiringOf(
    { balancing: QueueBalancingStrategy.TenantLeastInFlight, maxConcurrentPerTenant: 2 },
    {
      executionLeases: stores.leases,
      rootQueue: stores.rootQueue,
      childQueue: stores.childQueue,
      clock,
    },
  );
  await fairness.claimed("root", (f) => stores.rootQueue.claimNextQueued(undefined, undefined, f));
  await fairness.skippedWhileWaiting("root", stores.rootQueue);
  await fairness.claimed("child", (f) =>
    stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, f),
  );

  // 3. Active tenants gauge
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  const meter = provider.getMeter("single-backend-test");
  const reg = rootGaugesOf(meter, {
    rootQueue: stores.rootQueue,
    queue: stores.childQueue,
    clock,
    log: silentLog,
  });
  meter.addBatchObservableCallback(reg.callback, reg.observables);
  await reader.forceFlush();
  await provider.shutdown();

  expect(listDemandSpy).not.toHaveBeenCalled();
  expect(filterRootsSpy).not.toHaveBeenCalled();
  expect(rootActiveSpy).not.toHaveBeenCalled();
  expect(childActiveSpy).not.toHaveBeenCalled();
  expect(rootTenantsSpy).not.toHaveBeenCalled();
  expect(childTenantsSpy).not.toHaveBeenCalled();
}

describe("single-backend stores make zero split-queue queries (#786, #1616)", () => {
  it("in-memory", async () => {
    const clock = new VirtualClock(new Date(TEST_START));
    const storeClock = storeClockOf(clock);
    const app = applicationContextOf({
      name: "app",
      version: "1",
      instanceId: "i1",
      startedAt: clock.now(),
      profiles: ["test"],
    });
    const db = new InMemoryDatabase();
    await verifyZeroExtraCalls(
      {
        leases: new InMemoryExecutionLeaseRepository(storeClock, app, db),
        records: new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db),
        pausedExecutions: new InMemoryPausedExecutionRepository(db),
        rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, app, db),
        childQueue: new InMemoryChildExecutionQueueRepository(clock, app, db),
      },
      clock,
    );
  });

  it("sqlite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agboss-single-backend-"));
    const clock = new VirtualClock(new Date(TEST_START));
    const storeClock = storeClockOf(clock);
    const app = applicationContextOf({
      name: "app",
      version: "1",
      instanceId: "i1",
      startedAt: clock.now(),
      profiles: ["test"],
    });
    const conn = new SqliteConnection(
      openedSettings({ kind: "sqlite", path: join(dir, "db.sqlite") }),
    );
    try {
      await verifyZeroExtraCalls(
        {
          leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
          records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
          pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
          rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
          childQueue: new SqliteChildExecutionQueueRepository(conn, clock, app),
        },
        clock,
      );
    } finally {
      conn.onDestroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
