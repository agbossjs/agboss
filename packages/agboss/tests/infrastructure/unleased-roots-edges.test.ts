/**
 * #786: targeted edge-case tests for the `unleased-roots` mutation shard —
 * paged child demand, paging option bounds, cluster demand helpers, refusing sweep,
 * left-work guards, waiting look, wake refuser, KEDA wake query messages,
 * demand gauges, and in-memory/SQLite split demand, wake queues, clauses, and refusals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Meter, ObservableGauge } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cannotCount,
  resolvedChildDemandPaging,
} from "../../src/application/child-demand-options.js";
import {
  childDemandByRoot,
  type PagedChildDemandStores,
} from "../../src/application/child-demand-paged.js";
import {
  applicationDemandOf,
  applicationUnclaimableOf,
  clusterDemandOf,
  rememberOwnBuild,
  withSchedules,
  type DemandStores,
} from "../../src/application/cluster-demand.js";
import { retryAt } from "../../src/application/hold-action-plan.js";
import { leaveErasureOf, leavePauseOf, leaveRootOf } from "../../src/application/left-work.js";
import { refusingSweepOf } from "../../src/application/refusing-sweep.js";
import { waitingLookOf, type WaitingSources } from "../../src/application/waiting-look.js";
import { wakeRefuserOf, type RefusalStore } from "../../src/application/wake-refuser.js";
import type { BuiltApp } from "../../src/app/create-app.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { kedaWakeQueryOf } from "../../src/deploy/keda-queries.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { CLUSTER_LEASE_EXPIRY } from "../../src/infrastructure/cluster-lease-types.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { dueHoldActionsIn } from "../../src/infrastructure/in-memory-due-holds.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import {
  childDemandByRootIn,
  childDemandRootsIn,
} from "../../src/infrastructure/in-memory-split-demand.js";
import { demandRecordsOf, isMirrored } from "../../src/infrastructure/in-memory-wake-clauses.js";
import { waitingIn, waitingPageIn } from "../../src/infrastructure/in-memory-wake-queues.js";
import {
  forgetErasureRefusalsIn,
  forgetTreeRefusalsIn,
  refusedIn,
  refusedWorkIn,
  sweptRefusalsIn,
  versionIn,
} from "../../src/infrastructure/in-memory-wake-refusals.js";
import { isLatePausedRun } from "../../src/infrastructure/late-paused-run.js";
import { demandReadsOf } from "../../src/infrastructure/lease-demand-delegates.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import {
  childDemandByRootOf,
  childDemandRootsOf,
} from "../../src/infrastructure/sqlite/sqlite-split-demand.js";
import { askedOf } from "../../src/infrastructure/sqlite/sqlite-wake-clauses.js";
import { waitingPageOf } from "../../src/infrastructure/sqlite/sqlite-wake-queues.js";
import { refusedOn, refusedWorkOn } from "../../src/infrastructure/sqlite/sqlite-wake-refusals.js";
import {
  REFUSED_BY_BUILD,
  REFUSED_BY_FAILURE,
  REFUSED_ERASURE,
} from "../../src/infrastructure/wake-refusal-waits.js";
import {
  refusalOver,
  WakeRefusalKind,
  WakeRefusalReason,
} from "../../src/infrastructure/wake-refusals.js";
import type { ClusterWakeDemand } from "../../src/infrastructure/wake-demand.js";
import type { OwnBuild } from "../../src/app/own-build.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { ErasureJob } from "../../src/infrastructure/execution-erasure.js";
import { HoldReason, type HeldTree } from "../../src/infrastructure/execution-hold.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import type {
  ExecutionLeaseRow,
  TreeFenceRow,
} from "../../src/infrastructure/in-memory-database.js";
import type { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { demandGaugesOf } from "../../src/metrics/cluster-demand-gauges.js";
import { openedSettings } from "../../src/storage/settings.js";
import { TEST_START, VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seedRoot } from "../../src/testing/contracts/split-queues-helpers.js";
import type { Turn } from "../../src/turns/index.js";
import { ms, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { storeClockOf } from "../helpers/store-clock.js";

const silentLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

const makeInMemory = () => {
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
  const childQueue = new InMemoryChildExecutionQueueRepository(clock, app, db);
  const rootQueue = new InMemoryRootExecutionQueueRepository(storeClock, app, db);
  const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, db);
  const leases = new InMemoryExecutionLeaseRepository(storeClock, app, db);
  const pauses = new InMemoryPausedExecutionRepository(db);
  return { clock, app, db, childQueue, rootQueue, records, leases, pauses };
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const makeSqlite = () => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-unleased-edges-"));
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
  cleanups.push(() => {
    conn.onDestroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const leases = new SqliteExecutionLeaseRepository(conn, storeClock, app);
  const records = new SqliteExecutionRecordRepository(conn, clock, app, randomIdGenerator);
  const rootQueue = new SqliteRootExecutionQueueRepository(conn, storeClock, app);
  const childQueue = new SqliteChildExecutionQueueRepository(conn, clock, app);
  return { clock, conn, leases, records, rootQueue, childQueue };
};

describe("child-demand-options (#786)", () => {
  it("names the upgrade advice and validates all three paging bounds and error messages", () => {
    expect(cannotCount("foo").message).toContain(
      "upgrade the store package, and keep minReplicaCount at 1 until then",
    );
    expect(
      resolvedChildDemandPaging({
        childDemandPageSize: 1,
        childDemandMaxRoots: 1,
        childDemandMaxRunningIdsPerPage: 1,
      }),
    ).toEqual({ pageSize: 1, maxRoots: 1, maxRunningIds: 1 });
    expect(resolvedChildDemandPaging({ childDemandPageSize: 1000 }).pageSize).toBe(1000);
    expect(() => resolvedChildDemandPaging({ childDemandPageSize: 0 })).toThrow(
      new RangeError("childDemandPageSize must be an integer between 1 and 1000, got 0"),
    );
    expect(() => resolvedChildDemandPaging({ childDemandPageSize: 1001 })).toThrow(
      new RangeError("childDemandPageSize must be an integer between 1 and 1000, got 1001"),
    );
    expect(() => resolvedChildDemandPaging({ childDemandPageSize: 1.5 })).toThrow(
      new RangeError("childDemandPageSize must be an integer between 1 and 1000, got 1.5"),
    );
    expect(() => resolvedChildDemandPaging({ childDemandMaxRoots: 0 })).toThrow(
      new RangeError("childDemandMaxRoots must be an integer >= 1, got 0"),
    );
    expect(() => resolvedChildDemandPaging({ childDemandMaxRunningIdsPerPage: 0 })).toThrow(
      new RangeError("childDemandMaxRunningIdsPerPage must be an integer >= 1, got 0"),
    );
  });
});

describe("child-demand-paged (#786)", () => {
  it("handles missing store methods, query forwarding, dedupe, truncation, chunking, and retired filter", async () => {
    const empty = makeInMemory();
    await expect(
      childDemandByRoot(
        asFixture<PagedChildDemandStores>({
          childQueue: {},
          records: empty.records,
          executionLeases: empty.leases,
        }),
        {},
        {},
      ),
    ).rejects.toThrow(/ChildExecutionQueueRepository\.listDemandByRoot/);
    await expect(
      childDemandByRoot(
        asFixture<PagedChildDemandStores>({
          childQueue: empty.childQueue,
          records: {},
          executionLeases: empty.leases,
        }),
        {},
        {},
      ),
    ).rejects.toThrow(/ExecutionRecordRepository\.filterChildDemandRoots/);

    const listDemandByRoot = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "r-skip", queued: 9, runningExecutionIds: ["c-skip"] },
          { tenantId: "t", rootExecutionId: "r-no-q", queued: 5, runningExecutionIds: [] },
          { tenantId: "t", rootExecutionId: "r-stop", queued: 1, runningExecutionIds: ["c-stop"] },
          { tenantId: "t", rootExecutionId: "r-1", queued: 2, runningExecutionIds: ["c1", "c2"] },
        ],
        nextCursor: "cur-1",
        isTruncated: false,
      })
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "r-1", queued: 99, runningExecutionIds: ["c9"] },
          { tenantId: "t", rootExecutionId: "r-2", queued: 3, runningExecutionIds: ["c2", "c3"] },
        ],
        isTruncated: false,
      });
    const filterChildDemandRoots = vi
      .fn()
      .mockImplementation((trees: readonly { tenantId: string; rootExecutionId: string }[]) =>
        Promise.resolve(
          trees
            .filter((tree) => tree.rootExecutionId !== "r-skip")
            .map((tree) => ({
              ...tree,
              acceptsQueuedChildren: tree.rootExecutionId !== "r-no-q",
              isRunning: tree.rootExecutionId !== "r-stop",
            })),
        ),
      );
    const filterLiveLeases = vi.fn().mockResolvedValue(new Set(["t\u0000c1"]));
    const filterRetiredLeases = vi.fn().mockResolvedValue(new Set(["t\u0000c2"]));

    const demand = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: { listDemandByRoot },
        records: { filterChildDemandRoots },
        executionLeases: { filterLiveLeases, filterRetiredLeases },
      }),
      { buildId: "b1", primaryBuildId: "p1" },
      { childDemandPageSize: 2, childDemandMaxRoots: 6, childDemandMaxRunningIdsPerPage: 10 },
    );

    expect(listDemandByRoot).toHaveBeenNthCalledWith(
      1,
      { buildId: "b1", primaryBuildId: "p1" },
      { limit: 2, maxRunningIds: 10 },
    );
    expect("after" in (listDemandByRoot.mock.calls[0]?.[1] as object)).toBe(false);
    expect(listDemandByRoot).toHaveBeenNthCalledWith(
      2,
      { buildId: "b1", primaryBuildId: "p1" },
      { limit: 2, maxRunningIds: 10, after: "cur-1" },
    );
    expect(demand).toEqual({ queued: 6, unleasedRunning: 1, isTruncated: false });

    // Chunking + missing filterLiveLeases + missing filterRetiredLeases
    const manyRunning = {
      items: [
        {
          tenantId: "t",
          rootExecutionId: "r-many",
          queued: 0,
          runningExecutionIds: ["a", "b", "c"],
        },
      ],
    };
    const rootOk = [
      { tenantId: "t", rootExecutionId: "r-many", acceptsQueuedChildren: true, isRunning: true },
    ];
    await expect(
      childDemandByRoot(
        asFixture<PagedChildDemandStores>({
          childQueue: { listDemandByRoot: vi.fn().mockResolvedValue(manyRunning) },
          records: { filterChildDemandRoots: vi.fn().mockResolvedValue(rootOk) },
          executionLeases: {},
        }),
        {},
        { childDemandPageSize: 2, childDemandMaxRoots: 10 },
      ),
    ).rejects.toThrow(/ExecutionLeaseRepository\.filterLiveLeases/);

    const chunkLive = vi.fn().mockResolvedValue(new Set());
    const noRetired = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: { listDemandByRoot: vi.fn().mockResolvedValue(manyRunning) },
        records: { filterChildDemandRoots: vi.fn().mockResolvedValue(rootOk) },
        executionLeases: { filterLiveLeases: chunkLive, filterRetiredLeases: undefined },
      }),
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );
    expect(chunkLive).toHaveBeenCalledTimes(2);
    expect(chunkLive.mock.calls[0]?.[0]).toHaveLength(2);
    expect(chunkLive.mock.calls[1]?.[0]).toHaveLength(1);
    expect(noRetired).toEqual({ queued: 0, unleasedRunning: 3, isTruncated: false });

    // All live skips filterRetiredLeases
    const retiredSpy = vi.fn();
    await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi.fn().mockResolvedValue({
            items: [
              { tenantId: "t", rootExecutionId: "r-1", queued: 0, runningExecutionIds: ["a"] },
            ],
          }),
        },
        records: {
          filterChildDemandRoots: vi.fn().mockResolvedValue([
            {
              tenantId: "t",
              rootExecutionId: "r-1",
              acceptsQueuedChildren: true,
              isRunning: true,
            },
          ]),
        },
        executionLeases: {
          filterLiveLeases: vi.fn().mockResolvedValue(new Set(["t\u0000a"])),
          filterRetiredLeases: retiredSpy,
        },
      }),
      {},
      {},
    );
    expect(retiredSpy).not.toHaveBeenCalled();

    // maxRunningIds exact vs exceeded & page.items.length > remaining
    const exactIds = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi.fn().mockResolvedValue({
            items: [
              { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: ["a", "b"] },
            ],
          }),
        },
        records: {
          filterChildDemandRoots: vi.fn().mockResolvedValue([
            {
              tenantId: "t",
              rootExecutionId: "r-1",
              acceptsQueuedChildren: true,
              isRunning: true,
            },
          ]),
        },
        executionLeases: { filterLiveLeases: vi.fn().mockResolvedValue(new Set()) },
      }),
      {},
      { childDemandMaxRunningIdsPerPage: 2, childDemandMaxRoots: 1 },
    );
    expect(exactIds).toEqual({ queued: 1, unleasedRunning: 2, isTruncated: false });

    const exceededIds = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi.fn().mockResolvedValue({
            items: [
              {
                tenantId: "t",
                rootExecutionId: "r-1",
                queued: 1,
                runningExecutionIds: ["a", "b", "c"],
              },
            ],
          }),
        },
        records: {
          filterChildDemandRoots: vi.fn().mockResolvedValue([
            {
              tenantId: "t",
              rootExecutionId: "r-1",
              acceptsQueuedChildren: true,
              isRunning: true,
            },
          ]),
        },
        executionLeases: { filterLiveLeases: vi.fn().mockResolvedValue(new Set()) },
      }),
      {},
      { childDemandMaxRunningIdsPerPage: 2 },
    );
    expect(exceededIds).toEqual({ queued: 1, unleasedRunning: 2, isTruncated: true });

    const extraRoots = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi.fn().mockResolvedValue({
            items: [
              { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: [] },
              { tenantId: "t", rootExecutionId: "r-2", queued: 2, runningExecutionIds: [] },
            ],
          }),
        },
        records: {
          filterChildDemandRoots: vi.fn().mockResolvedValue([
            {
              tenantId: "t",
              rootExecutionId: "r-1",
              acceptsQueuedChildren: true,
              isRunning: true,
            },
          ]),
        },
        executionLeases: { filterLiveLeases: vi.fn() },
      }),
      {},
      { childDemandPageSize: 5, childDemandMaxRoots: 1 },
    );
    expect(extraRoots).toEqual({ queued: 1, unleasedRunning: 0, isTruncated: true });
  });
});

describe("cluster-demand, hold-action-plan, left-work, refusing-sweep (#786)", () => {
  it("handles schedule wrapping, truncation warning, rememberOwnBuild, and hold retryAt boundary", async () => {
    const warn = vi.fn();
    const { clock, childQueue, rootQueue, records, leases, pauses } = makeInMemory();
    const baseStores: DemandStores & { readonly schedules: ScheduleRepository } = {
      clock,
      childQueue,
      rootQueue,
      records,
      executionLeases: leases,
      pausedExecutions: pauses,
      schedules: asFixture<ScheduleRepository>({ countDue: vi.fn().mockResolvedValue(0) }),
      log: { ...silentLog, warn },
    };
    expect(withSchedules(baseStores, undefined)).toBe(baseStores);
    rememberOwnBuild(baseStores, undefined);
    expect(await applicationUnclaimableOf(baseStores)()).toBeUndefined();
    expect(await applicationDemandOf(baseStores, undefined)()).toMatchObject({
      totalWakeDemand: 0,
    });

    // Truncation warning in clusterDemandOf
    const pagedChild = asFixture<DemandStores["childQueue"]>({
      listDemandByRoot: vi.fn().mockResolvedValue({ items: [], isTruncated: true }),
    });
    const truncated = await clusterDemandOf({ ...baseStores, childQueue: pagedChild });
    expect(truncated.isTruncated).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      "metrics.wake-demand-truncated",
      "the wake demand scan reached childDemandMaxRoots: totalWakeDemand is fail-closed (>= 1) — raise childDemandMaxRoots or investigate backlog",
    );

    // hold-action-plan retryAt boundary: kept === now + after replaces with now + after
    expect(retryAt({ tree: asFixture<HeldTree>({ nextActionAt: 1100 }), now: 1000 }, ms(100))).toBe(
      1100,
    );
    expect(retryAt({ tree: asFixture<HeldTree>({ nextActionAt: 1099 }), now: 1000 }, ms(100))).toBe(
      1099,
    );
  });

  it("left-work guards undefined refuser/version and refusing-sweep runs all four maps", async () => {
    await expect(
      leavePauseOf(undefined)(
        asFixture<PauseRecord>({
          tenantId: "t",
          pauseId: "p",
          rootExecutionId: "r",
          expiresAt: new Date(1),
        }),
        WakeRefusalKind.Expiry,
        WakeRefusalReason.Failed,
      ),
    ).resolves.toBeUndefined();
    await expect(
      leaveRootOf(undefined)(
        asFixture<QueuedRootExecution>({ tenantId: "t", executionId: "e" }),
        WakeRefusalReason.Blocked,
      ),
    ).resolves.toBeUndefined();
    await expect(
      leaveRootOf(undefined)(
        asFixture<QueuedRootExecution>({ tenantId: "t", executionId: "e" }),
        WakeRefusalReason.Failed,
      ),
    ).resolves.toBeUndefined();
    await expect(
      leaveErasureOf(undefined)(
        asFixture<ErasureJob>({ jobId: "j", selector: { tenantId: "t" } }),
        { reason: WakeRefusalReason.Blocked, isKeyMissing: true },
      ),
    ).resolves.toBeUndefined();
    await expect(
      leaveErasureOf(undefined)(
        asFixture<ErasureJob>({ jobId: "j", selector: { tenantId: "t" } }),
        { reason: WakeRefusalReason.Failed, isKeyMissing: false },
      ),
    ).resolves.toBeUndefined();

    const attempted = vi.fn((_tree, _attempt, work: () => Promise<unknown>) => work());
    const refuser = asFixture<Parameters<typeof refusingSweepOf>[1]>({ attempted });
    const signal = new AbortController().signal;
    const wf = asFixture<BuiltApp>({
      deps: { config: { name: "wf" } },
      recover: vi.fn().mockResolvedValue("rec"),
      closeOrphan: vi.fn().mockResolvedValue("orp"),
      wakeAnswered: vi.fn().mockResolvedValue("wak"),
      wakeParked: vi.fn().mockResolvedValue("prk"),
    });
    const swept = refusingSweepOf([wf], refuser, signal);
    const nullTurn = asFixture<Turn>({ runId: null, tenantId: "t", status: "running" });
    const endTurn = asFixture<Turn>({ runId: "r-1", tenantId: "t", status: "completed" });
    expect(await swept.workflows.get("wf")?.(nullTurn, signal)).toBe("rec");
    expect(attempted).not.toHaveBeenCalled();
    expect(await swept.orphans.get("wf")?.(endTurn)).toBe("orp");
    expect(await swept.wakes.get("wf")?.(endTurn)).toBe("wak");
    expect(await swept.parked.get("wf")?.(endTurn)).toBe("prk");
    expect(attempted).toHaveBeenCalledTimes(3);
    expect(attempted).toHaveBeenCalledWith(
      { tenantId: "t", rootExecutionId: "r-1" },
      { signal, isEnded: true },
      expect.any(Function),
    );
  });
});

describe("waiting-look and wake-refuser edges (#786)", () => {
  it("covers timing, sweep interval, optional methods, abort, child/root status, and blockedHere", async () => {
    let now = 1_000_000;
    const ac = new AbortController();
    const sweepWakeRefusals = vi.fn().mockResolvedValue(0);
    const findWaitingRows = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: "t",
            rowId: "r-1",
            rootExecutionId: "r-1",
            version: "1",
          },
        ],
        next: "n1",
      })
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedRoot,
            tenantId: "t",
            rowId: "r-2",
            rootExecutionId: "r-2",
            version: "2",
          },
        ],
      })
      .mockResolvedValueOnce({
        items: [
          {
            kind: WakeRefusalKind.QueuedChild,
            tenantId: "t",
            rowId: "c-1",
            rootExecutionId: "r-1",
            version: "1",
          },
        ],
      })
      .mockResolvedValueOnce({ items: [] });
    const blockedHere = vi.fn().mockResolvedValue(undefined);
    const leftByBuild = vi.fn().mockResolvedValue(undefined);
    const findRoot = vi
      .fn()
      .mockResolvedValueOnce({ status: ExecutionRecordStatus.Running, workflow: "wf" })
      .mockResolvedValueOnce({ status: ExecutionRecordStatus.Queued, workflow: "other" });
    const findChild = vi.fn().mockResolvedValue({ status: ExecutionRecordStatus.Running });

    const look = waitingLookOf(
      asFixture<WaitingSources>({
        infrastructure: {
          rootQueue: { findByTenantIdAndExecutionId: findRoot, codecBlocked: undefined },
          childQueue: { findByTenantIdAndExecutionId: findChild },
          clock: { now: () => new Date(now) },
          payloadCodec: undefined,
        },
        leases: { findWaitingRows, sweepWakeRefusals },
        own: {
          application: "app",
          ref: { buildId: "b1", buildSequence: 1 },
          snapshot: { workflows: {} },
          clock: { now: () => new Date(now) },
          records: { listBuilds: () => Promise.resolve([]) },
          refreshedRank: () => Promise.resolve(1),
        },
        claims: {},
        refuser: { blockedHere, leftByBuild },
        workflows: new Set(["wf"]),
        recipients: () => ["channel:c"],
        signal: ac.signal,
      }),
    );
    expect(look.name).toBe("waiting");
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);
    expect(leftByBuild).toHaveBeenCalledTimes(1);

    // Within 30s does not run again
    now += 29_999;
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);

    // At 30s runs without sweeping
    now += 1;
    findWaitingRows.mockResolvedValue(undefined);
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);

    // At 10m sweeps again
    now += 600_000;
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(2);
  });

  it("wake-refuser covers missing own/refuseWake, stopOf -> Ending, warning cap reset, and empty rootExecutionId", async () => {
    const warn = vi.fn();
    const refuseWake = vi.fn().mockResolvedValue(true);
    const leases = asFixture<RefusalStore>({
      wakeVersionOf: vi.fn().mockResolvedValue("2"),
      refuseWake,
      isCancelRequested: vi.fn().mockResolvedValue(false),
      stopOf: vi.fn().mockResolvedValue({ mode: "graceful" }),
    });
    const refuser = wakeRefuserOf(leases, undefined, { ...silentLog, warn });
    await expect(
      refuser
        .attempted({ tenantId: "t", rootExecutionId: "r-1" }, {}, () =>
          Promise.reject(new Error("fail")),
        )
        .catch(() => "caught"),
    ).resolves.toBe("caught");
    expect(refuseWake).toHaveBeenCalledWith(
      expect.objectContaining({ kind: WakeRefusalKind.Ending, application: "" }),
    );

    // Retry throwing non-IncompatibleResume does not call leftByBuild
    const retryRefuse = vi.fn().mockResolvedValue(true);
    const retryRefuser = wakeRefuserOf(
      asFixture<RefusalStore>({
        wakeVersionOf: vi.fn().mockResolvedValue("1"),
        refuseWake: retryRefuse,
        isCancelRequested: vi.fn().mockResolvedValue(false),
        stopOf: vi.fn().mockResolvedValue(undefined),
      }),
      asFixture<OwnBuild>({ ref: { buildId: "b1", buildSequence: 1 }, application: "app" }),
      { ...silentLog, warn },
    );
    let tries = 0;
    await expect(
      retryRefuser.attempted({ tenantId: "t", rootExecutionId: "r-2" }, {}, () => {
        tries += 1;
        return Promise.reject(
          tries === 1
            ? new ExecutionError.IncompatibleResume({
                paused: { workflowVersion: "1", configHash: "a".repeat(16) },
                current: { workflowVersion: "2", configHash: "b".repeat(16) },
                threadId: "th-1",
                executionId: "r-2",
              })
            : new Error("transient"),
        );
      }),
    ).rejects.toThrow("transient");
    expect(retryRefuse).not.toHaveBeenCalled();

    // Missing refuseWake does not throw
    const noOpRefuser = wakeRefuserOf(
      asFixture<RefusalStore>({
        wakeVersionOf: vi.fn().mockResolvedValue("1"),
        refuseWake: undefined,
      }),
      undefined,
      { ...silentLog, warn },
    );
    await expect(
      noOpRefuser.failed(
        { kind: WakeRefusalKind.Erasure, tenantId: "t", rowId: "j-0", rootExecutionId: "" },
        WakeRefusalReason.Failed,
      ),
    ).resolves.toBeUndefined();

    // Empty rootExecutionId omits executionId; warning set clears at 1000
    warn.mockClear();
    for (let i = 0; i <= 1000; i += 1) {
      await refuser.failed(
        {
          kind: WakeRefusalKind.Erasure,
          tenantId: "t",
          rowId: `j-${String(i)}`,
          rootExecutionId: "",
        },
        WakeRefusalReason.Failed,
      );
    }
    expect(warn).toHaveBeenCalledWith(
      "wake.work-refused",
      "work waits that wakes no worker of this build for now (erasure, failed): it is tried again later, and by any other build at once",
      {
        tenantId: "t",
        attributes: { kind: WakeRefusalKind.Erasure, reason: WakeRefusalReason.Failed },
      },
    );
    const countAfter1001 = warn.mock.calls.length;
    expect(countAfter1001).toBe(1001);
    await refuser.failed(
      { kind: WakeRefusalKind.Erasure, tenantId: "t", rowId: "j-0", rootExecutionId: "" },
      WakeRefusalReason.Failed,
    );
    expect(warn.mock.calls.length).toBe(countAfter1002());
    function countAfter1002() {
      return countAfter1001 + 1;
    }

    // lost refusal warning
    const lostRefuser = wakeRefuserOf(
      asFixture<RefusalStore>({
        wakeVersionOf: vi.fn().mockResolvedValue("1"),
        refuseWake: vi.fn().mockRejectedValue(new Error("db-down")),
      }),
      undefined,
      { ...silentLog, warn },
    );
    await lostRefuser.failed(
      { kind: WakeRefusalKind.QueuedRoot, tenantId: "t-lost", rowId: "r", rootExecutionId: "r" },
      WakeRefusalReason.Failed,
    );
    expect(warn).toHaveBeenCalledWith(
      "wake.refusal-lost",
      "refused work stays demand, for its refusal could not be kept (queued-root): Error: db-down",
      { tenantId: "t-lost" },
    );
  });
});

describe("keda-queries and demandGaugesOf (#786)", () => {
  it("reports exact messages for missing query/collection/database and invalid buildId/application", () => {
    expect(() =>
      kedaWakeQueryOf(
        {
          backend: "x",
          settings: { kind: "sqlite" },
          kedaWakeQuery: () => ({ scaler: "postgresql", query: "  ", targetValue: "1" }),
        },
        {},
      ),
    ).toThrow(/without a query/);
    expect(() =>
      kedaWakeQueryOf(
        {
          backend: "mongo",
          settings: { kind: "mongodb" },
          kedaWakeQuery: () => ({ scaler: "mongodb", query: "{}", targetValue: "1" }),
        },
        {},
      ),
    ).toThrow(/without a collection/);
    expect(() =>
      kedaWakeQueryOf(
        {
          backend: "mongo",
          settings: { kind: "mongodb" },
          kedaWakeQuery: () => ({
            scaler: "mongodb",
            collection: "c",
            query: "{}",
            targetValue: "1",
          }),
        },
        {},
      ),
    ).toThrow(/without a database/);
    expect(() =>
      kedaWakeQueryOf(
        { backend: "x", settings: { kind: "sqlite" }, kedaWakeQuery: undefined },
        { buildId: "bad id!" },
      ),
    ).toThrow(/a wake query takes a build id of letters, digits and \. _ : - only/);
    expect(() =>
      kedaWakeQueryOf(
        { backend: "x", settings: { kind: "sqlite" }, kedaWakeQuery: undefined },
        { application: "bad app!" },
      ),
    ).toThrow(/a wake query takes an application's name of letters, digits and \. _ : - only/);
  });

  it("observes due gauge, gauge metadata, truncation warning streaks, unregistered warning streaks, and unreadable message", async () => {
    const created: { name: string; options: unknown; gauge: ObservableGauge }[] = [];
    const meter = asFixture<Meter>({
      createObservableGauge: (name: string, options: unknown) => {
        const gauge = asFixture<ObservableGauge>({ name });
        created.push({ name, options, gauge });
        return gauge;
      },
    });
    const warn = vi.fn();
    const observed: { gauge: ObservableGauge; value: number; attrs?: unknown }[] = [];
    const result = asFixture<Parameters<ReturnType<typeof demandGaugesOf>["callback"]>[0]>({
      observe: (gauge: ObservableGauge, value: number, attrs?: unknown) => {
        observed.push({ gauge, value, attrs });
      },
    });

    const baseDemand: ClusterWakeDemand = {
      unleasedRunningRoots: 1,
      unfinishedMoves: 0,
      queuedRoots: 0,
      queuedChildren: 0,
      unleasedRunningChildren: 0,
      duePauseActions: 0,
      dueHoldActions: 0,
      dueSchedules: 7,
      unfinishedErasures: 0,
      totalWakeDemand: 8,
    };

    // No demand source is a no-op
    await demandGaugesOf(meter, { log: { ...silentLog, warn } }).callback(result);
    expect(observed).toHaveLength(0);
    expect(created[0]?.options).toEqual(
      expect.objectContaining({ unit: expect.any(String), description: expect.any(String) }),
    );

    // Truncated warning fires once per streak, resets when false
    const demandFn = vi
      .fn()
      .mockResolvedValueOnce({ ...baseDemand, isTruncated: true })
      .mockResolvedValueOnce({ ...baseDemand, isTruncated: true })
      .mockResolvedValueOnce({ ...baseDemand, isTruncated: false })
      .mockResolvedValueOnce({ ...baseDemand, isTruncated: true })
      .mockRejectedValueOnce(new Error("boom"));
    const unclaimableFn = vi
      .fn()
      .mockResolvedValueOnce({ unregistered: 2, offline: 0 })
      .mockResolvedValueOnce({ unregistered: 2, offline: 0 })
      .mockResolvedValueOnce({ unregistered: 0, offline: 0 })
      .mockResolvedValueOnce({ unregistered: 1, offline: 0 });
    const reg = demandGaugesOf(meter, {
      demand: demandFn,
      unclaimable: unclaimableFn,
      refused: undefined,
      log: { ...silentLog, warn },
    });
    for (let i = 0; i < 5; i += 1) await reg.callback(result);

    expect(
      warn.mock.calls.filter(([code]) => code === "metrics.wake-demand-truncated"),
    ).toHaveLength(2);
    expect(
      warn.mock.calls.filter(([code]) => code === "roots.pinned-build-unregistered"),
    ).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(
      "metrics.cluster-demand-unreadable",
      "the wake demand could not be read for the metrics: Error: boom",
    );
    expect(observed.some((one) => one.value === 7)).toBe(true);
  });
});

describe("in-memory and SQLite split demand, wake queues, clauses, and refusals (#786)", () => {
  it("covers in-memory split demand, wake queues, clauses, due holds, late paused run, and delegates", async () => {
    const { clock, db, childQueue, rootQueue, records, leases } = makeInMemory();
    const now = clock.now();

    // wake-refusal-waits & refusalOver
    expect(REFUSED_BY_FAILURE.first).toBeGreaterThan(0);
    expect(REFUSED_BY_FAILURE.most).toBeGreaterThanOrEqual(REFUSED_BY_FAILURE.first);
    expect(
      refusalOver(
        { version: "1", attempts: 1, nextAttemptAt: now.getTime() + 1000, buildSequence: 0 },
        {
          kind: WakeRefusalKind.Root,
          tenantId: "t",
          rowId: "r",
          rootExecutionId: "r",
          application: "app",
          version: "1",
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_BUILD,
        },
        now.getTime(),
      ).isKept,
    ).toBe(true);
    expect(REFUSED_ERASURE.first).toBeGreaterThan(0);

    // isLatePausedRun exact place boundary
    expect(
      isLatePausedRun(
        { status: ExecutionRecordStatus.Paused, place: 5 },
        { status: ExecutionRecordStatus.Running, place: 5 },
      ),
    ).toBe(false);
    expect(
      isLatePausedRun(
        { status: ExecutionRecordStatus.Paused, place: 5 },
        { status: ExecutionRecordStatus.Running, place: 6 },
      ),
    ).toBe(true);

    // demandReadsOf drops undefined methods
    const delegated = demandReadsOf(asFixture({ countUnfinishedErasures: undefined }));
    expect("countUnfinishedErasures" in delegated).toBe(false);

    // isMirrored checks exact CLUSTER_LEASE_EXPIRY
    expect(
      isMirrored(
        asFixture<ExecutionLeaseRow>({
          released: false,
          lease: { expiresAt: new Date(CLUSTER_LEASE_EXPIRY.getTime()) },
        }),
      ),
    ).toBe(true);
    expect(
      isMirrored(
        asFixture<ExecutionLeaseRow>({
          released: true,
          lease: { expiresAt: new Date(CLUSTER_LEASE_EXPIRY.getTime()) },
        }),
      ),
    ).toBe(false);

    // demandRecordsOf throws when missing
    expect(() => demandRecordsOf(new InMemoryDatabase())).toThrow(
      /no in-memory record store shares their database/,
    );

    // in-memory childQueue helpers & findOpen ASCII ordering before "Stryker was here!"
    expect(childQueue.asWorker("w2")).not.toBe(childQueue);
    await expect(childQueue.ping()).resolves.toBeUndefined();
    await expect(childQueue.countActiveTenants()).resolves.toBe(0);
    await expect(childQueue.listActiveTenants({ limit: 10 })).resolves.toEqual({ items: [] });
    await childQueue.saveIfAbsent(
      queuedChild("c-A", { tenantId: "A", rootExecutionId: "r-A", queuedAt: now }),
    );
    expect((await childQueue.findOpen(10)).items.map((one) => one.executionId)).toContain("c-A");
    expect(
      await childQueue.hasQueuedUnderCap({
        strategy: QueueBalancingStrategy.TenantLeastInFlight,
        maxConcurrentPerTenant: 2,
      }),
    ).toBe(true);
    expect(await childQueue.markWaitingForChildren("A", "c-A", true, 1)).toBe(false);
    await expect(
      childQueue.holdsDataOf({ tenantId: "A", rootExecutionId: "r-A", executionIds: ["c-A"] }),
    ).resolves.toBe(true);
    expect(childDemandByRootIn(db, now, {}, { limit: 0 })).toEqual({ items: [] });
    expect(childDemandByRootIn(db, now, {}, { limit: 1.5 })).toEqual({ items: [] });
    expect(childDemandByRootIn(db, now, {}, { limit: 1 }).items).toHaveLength(1);

    // Add 3 more roots so slice.at(-1) differs from slice.at(1)
    for (const r of ["r-B", "r-C", "r-D"]) {
      await childQueue.saveIfAbsent(
        queuedChild(`c-${r}`, { tenantId: "A", rootExecutionId: r, queuedAt: now }),
      );
    }
    const page3 = childDemandByRootIn(db, now, {}, { limit: 3 });
    expect(page3.nextCursor).toBe(treeKeyOf("A", "r-C"));

    // childDemandRootsIn
    expect(childDemandRootsIn(db, now, [{ tenantId: "A", rootExecutionId: "r-A" }], {})).toEqual([
      { tenantId: "A", rootExecutionId: "r-A", acceptsQueuedChildren: true, isRunning: false },
    ]);

    // dueHoldActionsIn: non-erased with liftAt === null vs erased vs liftAt !== null
    await seedRoot(
      { records, rootQueue, childQueue, leases, pausedExecutions: makeInMemory().pauses },
      { runId: "h-1", status: ExecutionRecordStatus.Running },
    );
    db.treeFences.set(
      treeKeyOf("default", "h-1"),
      asFixture<TreeFenceRow>({
        hold: { reason: HoldReason.CheckpointUnreadable, heldAt: now.getTime(), liftAt: null },
        holdActionAt: now.getTime(),
      }),
    );
    expect(dueHoldActionsIn(db, now, {})).toBe(1);
    db.treeFences.set(
      treeKeyOf("default", "h-1"),
      asFixture<TreeFenceRow>({
        hold: { reason: HoldReason.CheckpointUnreadable, heldAt: now.getTime(), liftAt: null },
        holdActionAt: now.getTime(),
        erasedAt: now.getTime(),
      }),
    );
    expect(dueHoldActionsIn(db, now, {})).toBe(0);
    db.treeFences.set(
      treeKeyOf("default", "h-1"),
      asFixture<TreeFenceRow>({
        hold: {
          reason: HoldReason.CheckpointUnreadable,
          heldAt: now.getTime(),
          liftAt: now.getTime(),
        },
        holdActionAt: now.getTime(),
      }),
    );
    expect(dueHoldActionsIn(db, now, {})).toBe(0);

    // waitingPageIn with tenant "A" and limit 3
    for (const id of ["a-1", "a-2", "a-3", "a-4"]) {
      await rootQueue.enqueue(queuedRoot(id, { tenantId: "A", queuedAt: now }));
    }
    const rPage = waitingPageIn(db, WakeRefusalKind.QueuedRoot, now, { query: {}, limit: 3 });
    expect(rPage.next).toBe(treeKeyOf("A", "a-3"));
    expect(waitingIn(db, WakeRefusalKind.Notice, now, {})).toEqual([]);

    // in-memory wake-refusals: key separator, buildId "" vs undefined, multiple (kind, reason), forgetTree/forgetErasure
    const r1 = {
      kind: WakeRefusalKind.QueuedRoot,
      tenantId: "ab",
      rowId: "c",
      rootExecutionId: "c",
    };
    const r2 = {
      kind: WakeRefusalKind.QueuedRoot,
      tenantId: "a",
      rowId: "bc",
      rootExecutionId: "bc",
    };
    await rootQueue.enqueue(queuedRoot("c", { tenantId: "ab", queuedAt: now }));
    await rootQueue.enqueue(queuedRoot("bc", { tenantId: "a", queuedAt: now }));
    const v1 = versionIn(db, r1) ?? "";
    const v2 = versionIn(db, r2) ?? "";
    expect(v1).not.toBe("");
    expect(v2).not.toBe("");
    expect(
      refusedIn(
        db,
        {
          ...r1,
          application: "app",
          version: v1,
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        now,
      ),
    ).toBe(true);
    expect(
      refusedIn(
        db,
        {
          ...r2,
          application: "app",
          version: v2,
          reason: WakeRefusalReason.Unknown,
          wait: REFUSED_BY_FAILURE,
        },
        now,
      ),
    ).toBe(true);
    // Same key for build: undefined and build: { buildId: "", buildSequence: 0 }
    const sizeBefore = db.wakeRefusals.size;
    expect(
      refusedIn(
        db,
        {
          ...r1,
          application: "app",
          build: { buildId: "", buildSequence: 0 },
          version: v1,
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        now,
      ),
    ).toBe(true);
    expect(db.wakeRefusals.size).toBe(sizeBefore);
    expect(refusedWorkIn(db, now)).toHaveLength(2);
    forgetTreeRefusalsIn(db, { tenantId: "ab", rootExecutionId: "c" });
    expect(refusedWorkIn(db, now)).toHaveLength(1);
    forgetErasureRefusalsIn(db, "nonexistent");
    expect(sweptRefusalsIn(db)).toBe(0);
  });

  it("covers SQLite split demand, wake clauses, wake queues, and wake refusals", async () => {
    const { clock, conn, leases, records, rootQueue, childQueue } = makeSqlite();
    const now = clock.now();
    const nowMs = now.getTime();
    const db = conn.database;

    expect(askedOf({ workflows: ["w1"] }).sql).not.toContain("r.run_id IS NULL OR");
    expect(childDemandByRootOf(db, nowMs, {}, { limit: 0 })).toEqual({ items: [] });
    expect(childDemandByRootOf(db, nowMs, {}, { limit: 1.5 })).toEqual({ items: [] });
    expect(childDemandRootsOf(db, nowMs, [], {})).toEqual([]);
    expect(
      childDemandRootsOf(db, nowMs, [{ tenantId: "t", rootExecutionId: "missing" }], {}),
    ).toEqual([
      { tenantId: "t", rootExecutionId: "missing", acceptsQueuedChildren: true, isRunning: false },
    ]);
    expect(
      childDemandRootsOf(db, nowMs, [{ tenantId: "t", rootExecutionId: "missing" }], {
        workflows: ["w1"],
      }),
    ).toEqual([
      { tenantId: "t", rootExecutionId: "missing", acceptsQueuedChildren: false, isRunning: false },
    ]);

    // Insert 4 roots in tenant "A" (ASCII before "Stryker was here!") for page.limit: 3 cursor check
    for (const id of ["a-1", "a-2", "a-3", "a-4"]) {
      await rootQueue.enqueue(queuedRoot(id, { tenantId: "A", queuedAt: now }));
      await childQueue.saveIfAbsent(
        queuedChild(`c-${id}`, { tenantId: "A", rootExecutionId: id, queuedAt: now }),
      );
    }
    const wPage = waitingPageOf(db, WakeRefusalKind.QueuedRoot, nowMs, { query: {}, limit: 3 });
    expect(wPage.items.map((one) => one.rowId)).toEqual(["a-1", "a-2", "a-3"]);
    expect(wPage.next).toBe(treeKeyOf("A", "a-3"));

    const dPage = childDemandByRootOf(db, nowMs, {}, { limit: 3 });
    expect(dPage.items.map((one) => one.rootExecutionId)).toEqual(["a-1", "a-2", "a-3"]);
    expect(dPage.nextCursor).toBe(treeKeyOf("A", "a-3"));
    expect(
      childDemandByRootOf(db, nowMs, {}, { limit: 1, after: "no-nul-here" }).items,
    ).toHaveLength(1);

    // SQLite refusedOn kept branch + refusedWorkOn grouping by kind:reason
    const v =
      (await leases.wakeVersionOf({
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "A",
        rowId: "a-1",
      })) ?? "";
    expect(v).not.toBe("");
    expect(
      refusedOn(
        db,
        {
          kind: WakeRefusalKind.QueuedRoot,
          tenantId: "A",
          rowId: "a-1",
          rootExecutionId: "a-1",
          application: "app",
          version: v,
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        nowMs,
      ),
    ).toBe(true);
    expect(
      refusedOn(
        db,
        {
          kind: WakeRefusalKind.QueuedRoot,
          tenantId: "A",
          rowId: "a-1",
          rootExecutionId: "a-1",
          application: "app",
          version: v,
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        nowMs + 100,
      ),
    ).toBe(true);
    const v2 =
      (await leases.wakeVersionOf({
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "A",
        rowId: "a-2",
      })) ?? "";
    expect(v2).not.toBe("");
    expect(
      refusedOn(
        db,
        {
          kind: WakeRefusalKind.QueuedRoot,
          tenantId: "A",
          rowId: "a-2",
          rootExecutionId: "a-2",
          application: "app",
          version: v2,
          reason: WakeRefusalReason.Unknown,
          wait: REFUSED_BY_FAILURE,
        },
        nowMs,
      ),
    ).toBe(true);
    expect(refusedWorkOn(db, nowMs)).toHaveLength(2);
    expect(records).toBeDefined();
  });
});
