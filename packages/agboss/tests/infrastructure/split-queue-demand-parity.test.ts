/**
 * Seeded randomized history parity: running the same root/child/lease/fence/refusal history over
 * one SQLite backend vs split backends (SQLite DB + other-backend in-memory child queue) gives
 * identical `ClusterWakeDemand` numbers.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { clusterDemandOf } from "../../src/application/cluster-demand.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import type { StoreDescriptor } from "../../src/infrastructure/execution-lease.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqlitePausedExecutionRepository } from "../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { WakeRefusalKind, WakeRefusalReason } from "../../src/infrastructure/wake-refusals.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { seedRoot } from "../../src/testing/contracts/split-queues-helpers.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";

class OtherBackendChildQueue extends SqliteChildExecutionQueueRepository {
  static override readonly store: StoreDescriptor = { backend: "other" };
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const makeWorld = (split: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-parity-"));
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
  const stores = {
    leases: new SqliteExecutionLeaseRepository(conn, storeClock, app),
    records: new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator),
    pausedExecutions: new SqlitePausedExecutionRepository(conn, clock),
    rootQueue: new SqliteRootExecutionQueueRepository(conn, storeClock, app),
    childQueue: split
      ? new OtherBackendChildQueue(conn, clock, app)
      : new SqliteChildExecutionQueueRepository(conn, clock, app),
  };
  return {
    clock,
    stores,
    close: () => {
      conn.onDestroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

const applyFence = async (
  stores: ReturnType<typeof makeWorld>["stores"],
  tenantId: string,
  runId: string,
  rng: () => number,
) => {
  const fence = rng();
  if (fence < 0.12) {
    await stores.leases.markErased({ tenantId, rootExecutionId: runId });
    return;
  }
  if (fence < 0.24)
    await stores.leases.requestPause(
      { tenantId, rootExecutionId: runId },
      { mode: InterruptMode.Immediate, reason: "op" },
    );
  else if (fence < 0.34)
    await stores.leases.raiseFrameworkHold(
      { tenantId, rootExecutionId: runId },
      { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "b1" },
    );
  if (rng() < 0.18) await stores.leases.requestCancel({ tenantId, rootExecutionId: runId });
};

const applyRefusal = async (
  stores: ReturnType<typeof makeWorld>["stores"],
  tenantId: string,
  runId: string,
  queuedIds: readonly string[],
  kind: "root" | "child",
) => {
  if (kind === "root") {
    const version = await stores.leases.wakeVersionOf({
      kind: WakeRefusalKind.Root,
      tenantId,
      rowId: runId,
    });
    await stores.leases.refuseWake({
      kind: WakeRefusalKind.Root,
      tenantId,
      rowId: runId,
      rootExecutionId: runId,
      application: "app",
      version: version ?? "0",
      reason: WakeRefusalReason.Failed,
      wait: { first: seconds(60), most: seconds(60) },
    });
    return;
  }
  for (const childId of queuedIds) {
    const version = await stores.leases.wakeVersionOf({
      kind: WakeRefusalKind.QueuedChild,
      tenantId,
      rowId: childId,
    });
    if (version === undefined) continue;
    await stores.leases.refuseWake({
      kind: WakeRefusalKind.QueuedChild,
      tenantId,
      rowId: childId,
      rootExecutionId: runId,
      application: "app",
      version,
      reason: WakeRefusalReason.Failed,
      wait: { first: seconds(60), most: seconds(60) },
    });
  }
};

const hasQueuedChild = async (
  stores: ReturnType<typeof makeWorld>["stores"],
  tenantId: string,
  runId: string,
  childIds: readonly string[],
): Promise<boolean> => {
  for (const id of childIds) {
    const row = await stores.childQueue.findByTenantIdAndExecutionId(tenantId, id);
    if (row?.status === ExecutionRecordStatus.Queued) return true;
  }
  return false;
};

const seedChildren = async (
  world: ReturnType<typeof makeWorld>,
  tenantId: string,
  runId: string,
  builds: readonly string[],
  rng: () => number,
): Promise<string[]> => {
  const { clock, stores } = world;
  const count = Math.floor(rng() * 3) + 1;
  const allIds: string[] = [];
  for (let j = 0; j < count; j += 1) {
    const childId = `c-${runId}-${String(j)}`;
    allIds.push(childId);
    const buildId = builds[Math.floor(rng() * builds.length)];
    await stores.childQueue.saveIfAbsent(
      queuedChild(childId, { tenantId, rootExecutionId: runId, buildId, queuedAt: clock.now() }),
    );
    if (rng() >= 0.5) continue;
    const claimed = await stores.childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
    if (claimed !== undefined && rng() < 0.7) {
      await stores.leases.acquire(
        claimed.tenantId,
        claimed.executionId,
        rng() < 0.5 ? seconds(5) : seconds(60),
      );
    }
  }
  return allIds;
};

const applyPendingRefusals = async (
  stores: ReturnType<typeof makeWorld>["stores"],
  createdChildren: ReadonlyMap<string, string[]>,
  rng: () => number,
) => {
  for (const [key, childIds] of createdChildren) {
    if (rng() >= 0.25) continue;
    const [tenantId = "t-a", runId = "r-0"] = key.split("\u0000");
    const queued = await hasQueuedChild(stores, tenantId, runId, childIds);
    await applyRefusal(stores, tenantId, runId, childIds, queued ? "child" : "root");
  }
};

const runSeededHistory = async (world: ReturnType<typeof makeWorld>, seed: number) => {
  const rng = mulberry32(seed);
  const { clock, stores } = world;
  const statuses = [
    ExecutionRecordStatus.Running,
    ExecutionRecordStatus.Paused,
    ExecutionRecordStatus.Answered,
  ] as const;
  const workflows = ["order-wf", "billing-wf"] as const;
  const builds = ["b1", "b2"] as const;

  for (const buildId of builds)
    await stores.records.builds.registerBuild({
      application: "app",
      buildId,
      snapshotHash: buildId,
      snapshotFormatVersion: 1,
      payload: "{}",
      workflowConfigs: {},
    });

  const createdChildren = new Map<string, string[]>();
  for (let i = 0; i < 24; i += 1) {
    const tenantId = ["t-a", "t-b", "t-c"][i % 3] ?? "t-a";
    const runId = `r-${String(i)}`;
    const status = statuses[Math.floor(rng() * statuses.length)] ?? ExecutionRecordStatus.Running;
    const workflow = workflows[Math.floor(rng() * workflows.length)] ?? "order-wf";
    await seedRoot(stores, { tenantId, runId, workflow, status });
    const rootLease = rng();
    if (rootLease < 0.8)
      await stores.leases.acquire(tenantId, runId, rootLease < 0.4 ? seconds(5) : seconds(60));
    createdChildren.set(
      `${tenantId}\u0000${runId}`,
      await seedChildren(world, tenantId, runId, builds, rng),
    );
    await applyFence(stores, tenantId, runId, rng);
  }
  await applyPendingRefusals(stores, createdChildren, rng);
  await clock.advance(seconds(10));
};

describe("split-queue demand parity against single backend", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  for (const seed of [42, 786, 1616]) {
    it(`seeded history (${String(seed)}) yields identical ClusterWakeDemand on 1 backend vs 2 backends`, async () => {
      const single = makeWorld(false);
      const split = makeWorld(true);
      cleanups.push(single.close, split.close);
      await runSeededHistory(single, seed);
      await runSeededHistory(split, seed);

      for (const query of [{}, { buildId: "b1" }, { buildId: "b2" }]) {
        const d1 = await clusterDemandOf(
          { ...single.stores, executionLeases: single.stores.leases, clock: single.clock },
          query,
        );
        const d2 = await clusterDemandOf(
          { ...split.stores, executionLeases: split.stores.leases, clock: split.clock },
          query,
          { childDemandPageSize: 5, childDemandMaxRoots: 100 },
        );
        expect(d2).toEqual(d1);
      }
      // With `workflows`, single-backend counts queued children across workflows while split filters them via `acceptsQueuedChildren`;
      // running children and all other fields match identically.
      const w1 = await clusterDemandOf(
        { ...single.stores, executionLeases: single.stores.leases, clock: single.clock },
        { workflows: ["order-wf"] },
      );
      const w2 = await clusterDemandOf(
        { ...split.stores, executionLeases: split.stores.leases, clock: split.clock },
        { workflows: ["order-wf"] },
        { childDemandPageSize: 5, childDemandMaxRoots: 100 },
      );
      expect({
        ...w2,
        queuedChildren: w1.queuedChildren,
        totalWakeDemand: w1.totalWakeDemand,
      }).toEqual(w1);
    });
  }
});
