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
  childDemandIn,
  countingUnleasedRoots,
  unleasedRootsIn,
} from "../../src/infrastructure/in-memory-demand.js";
import {
  liveLeasesOn,
  retiredLeasesOn,
} from "../../src/infrastructure/sqlite/sqlite-lease-filters.js";
import {
  childDemandByRootIn,
  childDemandRootsIn,
} from "../../src/infrastructure/in-memory-split-demand.js";
import { demandRecordsOf, isMirrored } from "../../src/infrastructure/in-memory-wake-clauses.js";
import { waitingIn, waitingPageIn } from "../../src/infrastructure/in-memory-wake-queues.js";
import {
  forgetErasureRefusalsIn,
  forgetTreeRefusalsIn,
  isRefused,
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
import { ErasureKind, ErasureStatus } from "../../src/infrastructure/execution-erasure.js";
import type { ErasureJob } from "../../src/infrastructure/execution-erasure.js";
import type { ErasureJobRow } from "../../src/infrastructure/in-memory-erasure-leases.js";
import type { StoredMailbox } from "../../src/infrastructure/pause-mailboxes.js";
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
    const truncatedWarnings = () =>
      warn.mock.calls.filter(([code]) => code === "metrics.wake-demand-truncated");
    await reg.callback(result);
    expect(truncatedWarnings()).toHaveLength(1);
    await reg.callback(result);
    expect(truncatedWarnings()).toHaveLength(1);
    await reg.callback(result);
    expect(truncatedWarnings()).toHaveLength(1);
    await reg.callback(result);
    expect(truncatedWarnings()).toHaveLength(2);
    await reg.callback(result);

    expect(truncatedWarnings()).toHaveLength(2);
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
    expect(childDemandByRootIn(db, now, {}, { limit: -1 })).toEqual({ items: [] });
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
    const emptyRowsDb = asFixture<typeof db>({
      prepare: () => ({ all: () => [] }),
    });
    expect(
      childDemandRootsOf(emptyRowsDb, nowMs, [{ tenantId: "t", rootExecutionId: "absent" }], {}),
    ).toStrictEqual([
      { tenantId: "t", rootExecutionId: "absent", acceptsQueuedChildren: true, isRunning: false },
    ]);
    expect(
      childDemandRootsOf(emptyRowsDb, nowMs, [{ tenantId: "t", rootExecutionId: "absent" }], {
        workflows: ["w1"],
      }),
    ).toStrictEqual([
      { tenantId: "t", rootExecutionId: "absent", acceptsQueuedChildren: false, isRunning: false },
    ]);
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
    expect(childDemandByRootOf(db, nowMs, {}, { limit: -1 })).toEqual({ items: [] });
    expect(childDemandByRootOf(db, nowMs, {}, { limit: -2 })).toEqual({ items: [] });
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

  it("kills remaining unleased-roots mutants across child-demand-paged, cluster-demand, in-memory stores, sqlite stores, and gauges", async () => {
    // --- child-demand-paged.ts ---
    // Duplicate child across two roots is counted once when unleased & unretired
    const dupList = vi.fn().mockResolvedValueOnce({
      items: [
        { tenantId: "t", rootExecutionId: "r-1", queued: 0, runningExecutionIds: ["shared"] },
        { tenantId: "t", rootExecutionId: "r-2", queued: 0, runningExecutionIds: ["shared"] },
      ],
    });
    const dupFilter = vi.fn().mockResolvedValue([
      { tenantId: "t", rootExecutionId: "r-1", acceptsQueuedChildren: true, isRunning: true },
      { tenantId: "t", rootExecutionId: "r-2", acceptsQueuedChildren: true, isRunning: true },
    ]);
    const dupLive = vi.fn().mockResolvedValue(new Set());
    const dupRes = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: { listDemandByRoot: dupList },
        records: { filterChildDemandRoots: dupFilter },
        executionLeases: { filterLiveLeases: dupLive },
      }),
      {},
      { childDemandPageSize: 10, childDemandMaxRoots: 10 },
    );
    expect(dupRes.unleasedRunning).toBe(1);
    expect(dupList.mock.calls[0]?.[0]).toEqual({});
    expect("buildId" in (dupList.mock.calls[0]?.[0] as object)).toBe(false);
    expect("primaryBuildId" in (dupList.mock.calls[0]?.[0] as object)).toBe(false);

    // children.length === 0 returns 0 without reading filterLiveLeases
    await expect(
      childDemandByRoot(
        asFixture<PagedChildDemandStores>({
          childQueue: {
            listDemandByRoot: vi.fn().mockResolvedValue({
              items: [
                { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: [] },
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
          executionLeases: { filterLiveLeases: undefined },
        }),
        {},
        {},
      ),
    ).resolves.toEqual({ queued: 1, unleasedRunning: 0, isTruncated: false });

    // children.length exact multiple of pageSize does not issue an empty chunk call
    const exactLive = vi.fn().mockResolvedValue(new Set());
    await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi.fn().mockResolvedValue({
            items: [
              {
                tenantId: "t",
                rootExecutionId: "r-1",
                queued: 0,
                runningExecutionIds: ["c1", "c2"],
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
        executionLeases: { filterLiveLeases: exactLive },
      }),
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );
    expect(exactLive).toHaveBeenCalledTimes(1);

    // Duplicate-only page skips filterChildDemandRoots
    const onlyDupFilter = vi
      .fn()
      .mockResolvedValue([
        { tenantId: "t", rootExecutionId: "r-1", acceptsQueuedChildren: true, isRunning: true },
      ]);
    await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: {
          listDemandByRoot: vi
            .fn()
            .mockResolvedValueOnce({
              items: [
                { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: [] },
              ],
              nextCursor: "c1",
            })
            .mockResolvedValueOnce({
              items: [
                { tenantId: "t", rootExecutionId: "r-1", queued: 9, runningExecutionIds: [] },
              ],
            }),
        },
        records: { filterChildDemandRoots: onlyDupFilter },
        executionLeases: { filterLiveLeases: vi.fn() },
      }),
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 10 },
    );
    expect(onlyDupFilter).toHaveBeenCalledTimes(1);

    // 2-page scan respects remaining = maxRoots - scanned AND slices page.items to remaining
    const twoPageList = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: [] },
          { tenantId: "t", rootExecutionId: "r-2", queued: 1, runningExecutionIds: [] },
        ],
        nextCursor: "c1",
      })
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "r-3", queued: 2, runningExecutionIds: [] },
          { tenantId: "t", rootExecutionId: "r-4", queued: 50, runningExecutionIds: [] },
        ],
      });
    const twoPageFilter = vi.fn((trees: readonly { tenantId: string; rootExecutionId: string }[]) =>
      Promise.resolve(
        trees.map((tree) => ({ ...tree, acceptsQueuedChildren: true, isRunning: true })),
      ),
    );
    const twoPageRes = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: { listDemandByRoot: twoPageList },
        records: { filterChildDemandRoots: twoPageFilter },
        executionLeases: { filterLiveLeases: vi.fn() },
      }),
      {},
      { childDemandPageSize: 2, childDemandMaxRoots: 3 },
    );
    expect(twoPageList).toHaveBeenNthCalledWith(
      2,
      {},
      { limit: 1, maxRunningIds: 1000, after: "c1" },
    );
    expect(twoPageRes).toEqual({ queued: 4, unleasedRunning: 0, isTruncated: true });

    // Non-empty short page advances scanned by batch.length, not pageSize
    const shortList = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "r-1", queued: 1, runningExecutionIds: [] },
          { tenantId: "t", rootExecutionId: "r-2", queued: 1, runningExecutionIds: [] },
        ],
        nextCursor: "c1",
      })
      .mockResolvedValueOnce({
        items: [{ tenantId: "t", rootExecutionId: "r-3", queued: 3, runningExecutionIds: [] }],
      });
    const shortRes = await childDemandByRoot(
      asFixture<PagedChildDemandStores>({
        childQueue: { listDemandByRoot: shortList },
        records: { filterChildDemandRoots: twoPageFilter },
        executionLeases: { filterLiveLeases: vi.fn() },
      }),
      {},
      { childDemandPageSize: 5, childDemandMaxRoots: 4 },
    );
    expect(shortList).toHaveBeenCalledTimes(2);
    expect(shortRes).toEqual({ queued: 5, unleasedRunning: 0, isTruncated: false });

    // --- cluster-demand.ts ---
    const im = makeInMemory();
    const countDue = vi.fn().mockResolvedValue(5);
    const schedStores: DemandStores & { readonly schedules: ScheduleRepository } = {
      clock: im.clock,
      childQueue: im.childQueue,
      rootQueue: im.rootQueue,
      records: im.records,
      executionLeases: im.leases,
      pausedExecutions: im.pauses,
      schedules: asFixture<ScheduleRepository>({ countDue }),
    };
    const wrapped = withSchedules(schedStores, "shop");
    expect(await wrapped.dueSchedules?.(im.clock.now())).toBe(5);
    expect(countDue).toHaveBeenCalledExactlyOnceWith("shop");

    const ownBuild = asFixture<OwnBuild>({
      application: "shop",
      ref: { buildId: "b1", buildSequence: 1 },
      sources: { buildId: "b1" },
      records: { listBuilds: () => Promise.resolve([]) },
    });
    rememberOwnBuild(schedStores, ownBuild);
    rememberOwnBuild(schedStores, undefined);
    expect(await applicationUnclaimableOf(schedStores)()).toEqual({
      unregistered: 0,
      offline: 0,
    });

    // --- in-memory-child-execution-queue.repository.ts ---
    expect(InMemoryChildExecutionQueueRepository.claimsFairly).toBe(true);
    const worker = im.childQueue.asWorker("worker-2");
    expect(worker).toBeInstanceOf(InMemoryChildExecutionQueueRepository);
    await im.childQueue.saveIfAbsent(
      queuedChild("c-wait", {
        tenantId: "t",
        rootExecutionId: "r-wait",
        queuedAt: im.clock.now(),
      }),
    );
    const claimed = await worker.claimFirstByStatusQueuedOrderByDepthDesc();
    expect(claimed?.instanceId).toBe("worker-2");
    const waitLease = im.db.executionLeases.get(treeKeyOf("t", "c-wait"));
    const waitToken = waitLease?.lease.token ?? 0;
    im.db.executionLeases.set(
      treeKeyOf("t", "c-wait"),
      asFixture<ExecutionLeaseRow>({
        ...waitLease,
        released: false,
        lease: {
          tenantId: "t",
          rootExecutionId: "c-wait",
          token: waitToken + 1,
          holderInstanceId: "worker-2",
          acquiredAt: im.clock.now(),
          expiresAt: new Date(im.clock.now().getTime() + 60_000),
        },
      }),
    );
    expect(await im.childQueue.markWaitingForChildren("t", "c-wait", true, waitToken + 1)).toBe(
      true,
    );
    await im.childQueue.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(await im.childQueue.findByTenantIdAndExecutionId("t", "c-wait")).toBeUndefined();

    // --- in-memory-demand.ts ---
    const mirIm = makeInMemory();
    const mirNow = mirIm.clock.now();
    await seedRoot(
      {
        records: mirIm.records,
        rootQueue: mirIm.rootQueue,
        childQueue: mirIm.childQueue,
        leases: mirIm.leases,
        pausedExecutions: mirIm.pauses,
      },
      { runId: "mir-root", status: ExecutionRecordStatus.Running },
    );
    mirIm.db.executionLeases.set(
      treeKeyOf("default", "mir-root"),
      asFixture<ExecutionLeaseRow>({
        released: false,
        lease: {
          tenantId: "default",
          rootExecutionId: "mir-root",
          token: 1,
          holderInstanceId: "h",
          acquiredAt: mirNow,
          expiresAt: new Date(CLUSTER_LEASE_EXPIRY.getTime()),
        },
      }),
    );
    mirIm.db.childQueue.set(
      treeKeyOf("default", "mir-child"),
      queuedChild("mir-child", {
        tenantId: "default",
        rootExecutionId: "mir-root",
        status: ExecutionRecordStatus.Running,
        queuedAt: mirNow,
      }),
    );
    mirIm.db.executionLeases.set(
      treeKeyOf("default", "mir-child"),
      asFixture<ExecutionLeaseRow>({
        released: false,
        lease: {
          tenantId: "default",
          rootExecutionId: "mir-child",
          token: 1,
          holderInstanceId: "h",
          acquiredAt: mirNow,
          expiresAt: new Date(CLUSTER_LEASE_EXPIRY.getTime()),
        },
      }),
    );
    expect(unleasedRootsIn(mirIm.db, mirNow, {}).clusterLeased).toEqual([
      { tenantId: "default", rootExecutionId: "mir-root" },
    ]);
    expect(childDemandIn(mirIm.db, mirNow, {}).clusterLeased).toEqual([
      { tenantId: "default", rootExecutionId: "mir-child" },
    ]);
    // Paused root with undefined pauseRows and empty statusTransitions returns unfinishedMoves: 0
    await seedRoot(
      {
        records: mirIm.records,
        rootQueue: mirIm.rootQueue,
        childQueue: mirIm.childQueue,
        leases: mirIm.leases,
        pausedExecutions: mirIm.pauses,
      },
      { runId: "paused-root", status: ExecutionRecordStatus.Paused },
    );
    const savedPauseRows = mirIm.db.pauseRows;
    mirIm.db.pauseRows = undefined;
    mirIm.db.statusTransitions.delete(treeKeyOf("default", "th-paused-root"));
    expect(mirIm.db.statusTransitions.get(treeKeyOf("default", "th-paused-root"))).toBeUndefined();
    expect(unleasedRootsIn(mirIm.db, mirNow, {}).unfinishedMoves).toBe(0);
    mirIm.db.pauseRows = savedPauseRows;
    expect(unleasedRootsIn(mirIm.db, mirNow, {}).unfinishedMoves).toBe(0);
    // countingUnleasedRoots with undefined onDatabase keeps existing demandRecords
    const existingRecords = mirIm.db.demandRecords;
    countingUnleasedRoots(mirIm.db, mirIm.clock, { onDatabase: undefined });
    expect(mirIm.db.demandRecords).toBe(existingRecords);

    expect(mrChildOrNull()).toBeDefined();
    function mrChildOrNull() {
      return mirIm.db.childQueue.get(treeKeyOf("default", "mir-child"));
    }
  });

  it("kills remaining in-memory split demand, wake queues, wake refusals, sqlite stores, and gauge mutants", async () => {
    const sdIm = makeInMemory();
    const sdNow = sdIm.clock.now();
    const d1 = new Date(sdNow.getTime());
    const d1Copy = new Date(sdNow.getTime());
    const d2 = new Date(sdNow.getTime() + 1000);
    sdIm.db.childQueue.set(
      treeKeyOf("t", "c-z"),
      queuedChild("c-z", {
        tenantId: "t",
        rootExecutionId: "r-1",
        status: ExecutionRecordStatus.Running,
        queuedAt: d2,
        buildId: "b1",
      }),
    );
    sdIm.db.childQueue.set(
      treeKeyOf("t", "c-a"),
      queuedChild("c-a", {
        tenantId: "t",
        rootExecutionId: "r-1",
        status: ExecutionRecordStatus.Running,
        queuedAt: d1,
      }),
    );
    sdIm.db.childQueue.set(
      treeKeyOf("t", "c-live"),
      queuedChild("c-live", {
        tenantId: "t",
        rootExecutionId: "r-1",
        status: ExecutionRecordStatus.Running,
        queuedAt: d1,
      }),
    );
    sdIm.db.executionLeases.set(
      treeKeyOf("t", "c-live"),
      asFixture<ExecutionLeaseRow>({
        released: false,
        lease: {
          tenantId: "t",
          rootExecutionId: "c-live",
          token: 1,
          holderInstanceId: "live",
          acquiredAt: sdNow,
          expiresAt: new Date(sdNow.getTime() + 60_000),
        },
      }),
    );
    sdIm.db.childQueue.set(
      treeKeyOf("t", "c-done"),
      queuedChild("c-done", {
        tenantId: "t",
        rootExecutionId: "r-done",
        status: ExecutionRecordStatus.Answered,
        queuedAt: d1,
      }),
    );
    const runOnly = childDemandByRootIn(sdIm.db, sdNow, {}, { limit: 10, maxRunningIds: 2 });
    expect(runOnly.isTruncated).toBeUndefined();
    expect("isTruncated" in runOnly).toBe(false);
    expect(runOnly.items).toHaveLength(1);
    expect(runOnly.items[0]?.runningExecutionIds).toEqual(["c-a", "c-z"]);
    expect("oldestQueuedAt" in (runOnly.items[0] as object)).toBe(false);

    // oldestQueuedAt preserves earliest Date reference on tie
    await sdIm.childQueue.saveIfAbsent(
      queuedChild("q-1", { tenantId: "t", rootExecutionId: "r-q", queuedAt: d1 }),
    );
    await sdIm.childQueue.saveIfAbsent(
      queuedChild("q-2", { tenantId: "t", rootExecutionId: "r-q", queuedAt: d1Copy }),
    );
    await sdIm.childQueue.saveIfAbsent(
      queuedChild("q-refused", { tenantId: "t", rootExecutionId: "r-q", queuedAt: d2 }),
    );
    const qv = versionIn(sdIm.db, {
      kind: WakeRefusalKind.QueuedChild,
      tenantId: "t",
      rowId: "q-refused",
    });
    if (qv === undefined) throw new Error("expected queued child version");
    refusedIn(
      sdIm.db,
      {
        kind: WakeRefusalKind.QueuedChild,
        tenantId: "t",
        rowId: "q-refused",
        rootExecutionId: "r-q",
        application: "app",
        version: qv,
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_BY_FAILURE,
      },
      sdNow,
    );
    const qPage = childDemandByRootIn(sdIm.db, sdNow, {}, { limit: 10 });
    const rq = qPage.items.find((one) => one.rootExecutionId === "r-q");
    expect(rq?.queued).toBe(2);
    expect(rq?.oldestQueuedAt).toBe(d1);

    // remainingIds decrements across roots on one page
    sdIm.db.childQueue.set(
      treeKeyOf("t", "r2-a"),
      queuedChild("r2-a", {
        tenantId: "t",
        rootExecutionId: "r-2",
        status: ExecutionRecordStatus.Running,
        queuedAt: d1,
      }),
    );
    sdIm.db.childQueue.set(
      treeKeyOf("t", "r2-b"),
      queuedChild("r2-b", {
        tenantId: "t",
        rootExecutionId: "r-2",
        status: ExecutionRecordStatus.Running,
        queuedAt: d1,
      }),
    );
    const capped = childDemandByRootIn(sdIm.db, sdNow, {}, { limit: 10, maxRunningIds: 3 });
    expect(capped.isTruncated).toBe(true);
    expect(capped.items.find((i) => i.rootExecutionId === "r-1")?.runningExecutionIds).toHaveLength(
      2,
    );
    expect(capped.items.find((i) => i.rootExecutionId === "r-2")?.runningExecutionIds).toHaveLength(
      1,
    );

    // --- in-memory-wake-queues.ts ---
    const wqIm = makeInMemory();
    const wqNow = wqIm.clock.now();
    wqIm.db.rootQueue.set(
      treeKeyOf("t", "null-payload"),
      asFixture<QueuedRootExecution>({
        tenantId: "t",
        executionId: "null-payload",
        status: ExecutionRecordStatus.Queued,
        payload: null,
        queuedAt: wqNow,
      }),
    );
    wqIm.db.rootQueue.set(
      treeKeyOf("t", "no-claimed-at"),
      asFixture<QueuedRootExecution>({
        tenantId: "t",
        executionId: "no-claimed-at",
        status: ExecutionRecordStatus.Running,
        payload: {},
        claimedAt: undefined,
        queuedAt: wqNow,
      }),
    );
    expect(waitingIn(wqIm.db, WakeRefusalKind.QueuedRoot, wqNow, {})).toEqual([]);
    await wqIm.rootQueue.enqueue(queuedRoot("one", { tenantId: "t", queuedAt: wqNow }));
    expect(
      waitingPageIn(wqIm.db, WakeRefusalKind.QueuedRoot, wqNow, { query: {}, limit: 0 }),
    ).toEqual({ items: [] });
    expect(
      waitingPageIn(wqIm.db, WakeRefusalKind.QueuedRoot, wqNow, { query: {}, limit: 1 }),
    ).toEqual({ items: [expect.objectContaining({ rowId: "one" })] });
    const savedWqPauses = wqIm.db.pauseRows;
    wqIm.db.pauseRows = undefined;
    expect(waitingIn(wqIm.db, WakeRefusalKind.Notice, wqNow, {})).toEqual([]);
    wqIm.db.pauseRows = savedWqPauses;
    // Orphan mailbox (no pause record) shows only when buildId is undefined; future mailbox excluded
    wqIm.db.pauseRows = {
      pauses: () => [],
      mailboxes: () => [
        asFixture<StoredMailbox>({
          tenantId: "t",
          pauseId: "orphan",
          recipient: "listener:a",
          isDead: false,
          delivered: 0,
          notices: [{}],
          nextAttemptAt: new Date(wqNow.getTime() - 1),
          headWrittenAt: wqNow,
        }),
        asFixture<StoredMailbox>({
          tenantId: "t",
          pauseId: "future",
          recipient: "listener:b",
          isDead: false,
          delivered: 0,
          notices: [{}],
          nextAttemptAt: new Date(wqNow.getTime() + 60_000),
          headWrittenAt: wqNow,
        }),
        asFixture<StoredMailbox>({
          tenantId: "t",
          pauseId: "no-head",
          recipient: "listener:c",
          isDead: false,
          delivered: 0,
          notices: [{}],
          nextAttemptAt: new Date(wqNow.getTime() - 1),
          headWrittenAt: undefined,
        }),
      ],
      hasOpen: () => false,
    };
    expect(waitingIn(wqIm.db, WakeRefusalKind.Notice, wqNow, {})).toEqual([
      expect.objectContaining({ rowId: "orphan:listener:a", rootExecutionId: "" }),
    ]);
    expect(waitingIn(wqIm.db, WakeRefusalKind.Notice, wqNow, { buildId: "b1" })).toEqual([]);
    // Erased pause's notice is excluded
    wqIm.db.treeFences.set(
      treeKeyOf("t", "erased-root"),
      asFixture<TreeFenceRow>({ erasedAt: wqNow.getTime() }),
    );
    wqIm.db.pauseRows = {
      pauses: () => [
        asFixture<PauseRecord>({
          tenantId: "t",
          pauseId: "p-erased",
          rootExecutionId: "erased-root",
        }),
      ],
      mailboxes: () => [
        asFixture<StoredMailbox>({
          tenantId: "t",
          pauseId: "p-erased",
          recipient: "listener:x",
          isDead: false,
          delivered: 0,
          notices: [{}],
          nextAttemptAt: new Date(wqNow.getTime() - 1),
          headWrittenAt: wqNow,
        }),
      ],
      hasOpen: () => false,
    };
    expect(waitingIn(wqIm.db, WakeRefusalKind.Notice, wqNow, {})).toEqual([]);

    expect(wqIm.db.erasureJobs.size).toBe(0);
  });

  it("kills remaining wake-refusals, sqlite stores, and gauge mutants", async () => {
    const wrIm = makeInMemory();
    const wrNow = wrIm.clock.now();
    // Empty wakeRefusals short-circuits without consulting rootQueue
    const getSpy = vi.spyOn(wrIm.db.rootQueue, "get");
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.QueuedRoot, tenantId: "t", rowId: "x" },
        {},
        wrNow,
      ),
    ).toBe(false);
    expect(getSpy).not.toHaveBeenCalled();
    getSpy.mockRestore();

    wrIm.db.pauseRows = undefined;
    expect(
      versionIn(wrIm.db, { kind: WakeRefusalKind.Expiry, tenantId: "t", rowId: "p1" }),
    ).toBeUndefined();
    expect(
      versionIn(wrIm.db, { kind: WakeRefusalKind.Notice, tenantId: "t", rowId: "p1:r" }),
    ).toBeUndefined();
    expect(
      versionIn(wrIm.db, { kind: WakeRefusalKind.Erasure, tenantId: "t", rowId: "missing" }),
    ).toBeUndefined();
    wrIm.db.pauseRows = {
      pauses: () => [
        asFixture<PauseRecord>({
          tenantId: "other",
          pauseId: "p1",
          expiresAt: new Date(1000),
        }),
        asFixture<PauseRecord>({
          tenantId: "t",
          pauseId: "p2",
          expiresAt: new Date(2000),
        }),
      ],
      mailboxes: () => [
        asFixture<StoredMailbox>({
          tenantId: "other",
          pauseId: "p1",
          recipient: "r",
          headWrittenAt: new Date(1),
        }),
        asFixture<StoredMailbox>({
          tenantId: "t",
          pauseId: "p2",
          recipient: "r",
          headWrittenAt: new Date(2),
        }),
      ],
      hasOpen: () => false,
    };
    expect(
      versionIn(wrIm.db, { kind: WakeRefusalKind.Expiry, tenantId: "t", rowId: "p1" }),
    ).toBeUndefined();
    expect(
      versionIn(wrIm.db, { kind: WakeRefusalKind.Notice, tenantId: "t", rowId: "p1:r" }),
    ).toBeUndefined();

    // Two distinct rows with the same (kind, reason) aggregate into count: 2
    await wrIm.rootQueue.enqueue(queuedRoot("same-1", { tenantId: "t", queuedAt: wrNow }));
    await wrIm.rootQueue.enqueue(queuedRoot("same-2", { tenantId: "t", queuedAt: wrNow }));
    await wrIm.rootQueue.enqueue(queuedRoot("same-1", { tenantId: "t2", queuedAt: wrNow }));
    const wrV = String(wrNow.getTime());
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "same-1",
        rootExecutionId: "same-1",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_BY_FAILURE,
      },
      wrNow,
    );
    // Tenant mismatch is not refused
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.QueuedRoot, tenantId: "t2", rowId: "same-1" },
        {},
        wrNow,
      ),
    ).toBe(false);
    // Active refusal keeps its original reason; expired refusal replaces its reason
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "same-1",
        rootExecutionId: "same-1",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Unknown,
        wait: REFUSED_BY_FAILURE,
      },
      wrNow,
    );
    expect(refusedWorkIn(wrIm.db, wrNow)).toEqual([
      { kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Failed, count: 1 },
    ]);
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "same-1",
        rootExecutionId: "same-1",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Unknown,
        wait: REFUSED_BY_FAILURE,
      },
      new Date(wrNow.getTime() + REFUSED_BY_FAILURE.first + 1),
    );
    expect(
      refusedWorkIn(wrIm.db, new Date(wrNow.getTime() + REFUSED_BY_FAILURE.first + 1)),
    ).toEqual([{ kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Unknown, count: 1 }]);
    // Same (kind, reason) across two rows -> count: 2
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "same-2",
        rootExecutionId: "same-2",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Unknown,
        wait: REFUSED_BY_FAILURE,
      },
      new Date(wrNow.getTime() + REFUSED_BY_FAILURE.first + 1),
    );
    expect(
      refusedWorkIn(wrIm.db, new Date(wrNow.getTime() + REFUSED_BY_FAILURE.first + 1)),
    ).toEqual([{ kind: WakeRefusalKind.QueuedRoot, reason: WakeRefusalReason.Unknown, count: 2 }]);
    // forgetTreeRefusalsIn respects tenantId
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t2",
        rowId: "same-1",
        rootExecutionId: "same-1",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_BY_FAILURE,
      },
      wrNow,
    );
    forgetTreeRefusalsIn(wrIm.db, { tenantId: "t", rootExecutionId: "same-1" });
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.QueuedRoot, tenantId: "t2", rowId: "same-1" },
        {},
        wrNow,
      ),
    ).toBe(true);
    // forgetErasureRefusalsIn checks both kind === Erasure and rowId === jobId
    wrIm.db.erasureJobs.set(
      "job-1",
      asFixture<ErasureJobRow>({
        job: {
          jobId: "job-1",
          status: ErasureStatus.Blocked,
          epoch: 1,
          selector: { tenantId: "t" },
        },
        leaseUntil: 0,
      }),
    );
    wrIm.db.erasureJobs.set(
      "job-2",
      asFixture<ErasureJobRow>({
        job: {
          jobId: "job-2",
          status: ErasureStatus.Blocked,
          epoch: 1,
          selector: { tenantId: "t" },
        },
        leaseUntil: 0,
      }),
    );
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.Erasure,
        tenantId: "t",
        rowId: "job-1",
        rootExecutionId: "",
        application: "app",
        version: "1",
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_ERASURE,
      },
      wrNow,
    );
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.Erasure,
        tenantId: "t",
        rowId: "job-2",
        rootExecutionId: "",
        application: "app",
        version: "1",
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_ERASURE,
      },
      wrNow,
    );
    await wrIm.rootQueue.enqueue(queuedRoot("job-1", { tenantId: "t", queuedAt: wrNow }));
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "job-1",
        rootExecutionId: "job-1",
        application: "app",
        version: wrV,
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_BY_FAILURE,
      },
      wrNow,
    );
    forgetErasureRefusalsIn(wrIm.db, "job-1");
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.Erasure, tenantId: "t", rowId: "job-1" },
        {},
        wrNow,
      ),
    ).toBe(false);
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.Erasure, tenantId: "t", rowId: "job-2" },
        {},
        wrNow,
      ),
    ).toBe(true);
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.QueuedRoot, tenantId: "t", rowId: "job-1" },
        {},
        wrNow,
      ),
    ).toBe(true);
    // Build-scoped refusal with demandRecords === undefined is not active and is swept
    wrIm.db.demandRecords = undefined;
    await wrIm.rootQueue.enqueue(queuedRoot("build-only", { tenantId: "t", queuedAt: wrNow }));
    refusedIn(
      wrIm.db,
      {
        kind: WakeRefusalKind.QueuedRoot,
        tenantId: "t",
        rowId: "build-only",
        rootExecutionId: "build-only",
        application: "app",
        build: { buildId: "b1", buildSequence: 1 },
        version: wrV,
        reason: WakeRefusalReason.Incompatible,
        wait: REFUSED_BY_BUILD,
      },
      wrNow,
    );
    expect(
      isRefused(
        wrIm.db,
        { kind: WakeRefusalKind.QueuedRoot, tenantId: "t", rowId: "build-only" },
        { buildId: "b1" },
        wrNow,
      ),
    ).toBe(false);
    expect(sweptRefusalsIn(wrIm.db)).toBeGreaterThanOrEqual(1);

    // --- wake-refusals.ts ---
    const mismatchVersion = refusalOver(
      { version: "2", attempts: 3, nextAttemptAt: wrNow.getTime() + 10_000, buildSequence: 0 },
      {
        kind: WakeRefusalKind.Root,
        tenantId: "t",
        rowId: "r",
        rootExecutionId: "r",
        application: "app",
        version: "1",
        versionBefore: "0",
        reason: WakeRefusalReason.Failed,
        wait: REFUSED_BY_FAILURE,
      },
      wrNow.getTime(),
    );
    expect(mismatchVersion).toMatchObject({ isKept: false, attempts: 1 });
    const mismatchSeq = refusalOver(
      { version: "1", attempts: 3, nextAttemptAt: wrNow.getTime() + 10_000, buildSequence: 2 },
      {
        kind: WakeRefusalKind.Root,
        tenantId: "t",
        rowId: "r",
        rootExecutionId: "r",
        application: "app",
        build: { buildId: "b1", buildSequence: 3 },
        version: "1",
        reason: WakeRefusalReason.Incompatible,
        wait: REFUSED_BY_BUILD,
      },
      wrNow.getTime(),
    );
    expect(mismatchSeq).toMatchObject({ isKept: false, attempts: 1 });

    // --- sqlite-lease-filters.ts, sqlite-split-demand-roots.ts, sqlite-split-demand.ts, sqlite-wake-queues.ts, sqlite-wake-refusals.ts ---
    const sq = makeSqlite();
    const sqNow = sq.clock.now();
    const sqMs = sqNow.getTime();
    const sdb = sq.conn.database;
    const prepSpy = vi.spyOn(sdb, "prepare");
    expect(liveLeasesOn(sdb, sqMs, [])).toEqual(new Set());
    expect(retiredLeasesOn(sdb, [])).toEqual(new Set());
    expect(childDemandRootsOf(sdb, sqMs, [], {})).toEqual([]);
    expect(prepSpy).not.toHaveBeenCalled();
    prepSpy.mockRestore();

    // stop_mode makes a held root movable; missing tern record gives isRunning: false; null bundle fails workflow filter
    sdb
      .prepare(
        `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_reason, stop_mode)
         VALUES ('t', 'held-stop', 'checkpoint-unreadable', 'immediate')`,
      )
      .run();
    expect(
      childDemandRootsOf(sdb, sqMs, [{ tenantId: "t", rootExecutionId: "held-stop" }], {}),
    ).toEqual([
      {
        tenantId: "t",
        rootExecutionId: "held-stop",
        acceptsQueuedChildren: true,
        isRunning: false,
      },
    ]);
    expect(
      childDemandRootsOf(sdb, sqMs, [{ tenantId: "t", rootExecutionId: "held-stop" }], {
        workflows: ["wf"],
      }),
    ).toEqual([
      {
        tenantId: "t",
        rootExecutionId: "held-stop",
        acceptsQueuedChildren: false,
        isRunning: false,
      },
    ]);

    // Queued-only root skips runningIdsByRoot query and omits oldestQueuedAt on running-only root
    await sq.childQueue.saveIfAbsent(
      queuedChild("sq-q1", { tenantId: "t", rootExecutionId: "sq-rq", queuedAt: sqNow }),
    );
    const qOnlyPrep = vi.spyOn(sdb, "prepare");
    const qOnly = childDemandByRootOf(sdb, sqMs, {}, { limit: 10 });
    expect(qOnly.items).toHaveLength(1);
    expect(qOnlyPrep).toHaveBeenCalledTimes(1);
    qOnlyPrep.mockRestore();

    await sq.childQueue.saveIfAbsent(
      queuedChild("sq-r1", {
        tenantId: "t",
        rootExecutionId: "sq-rr",
        status: ExecutionRecordStatus.Running,
        queuedAt: sqNow,
      }),
    );
    await sq.childQueue.saveIfAbsent(
      queuedChild("sq-r2", {
        tenantId: "t",
        rootExecutionId: "sq-rr",
        status: ExecutionRecordStatus.Running,
        queuedAt: sqNow,
      }),
    );
    await sq.childQueue.saveIfAbsent(
      queuedChild("sq-r3", {
        tenantId: "t",
        rootExecutionId: "sq-rr",
        status: ExecutionRecordStatus.Running,
        queuedAt: sqNow,
      }),
    );
    sdb
      .prepare(
        "UPDATE child_execution_queue SET status = 'running' WHERE execution_id IN ('sq-r1', 'sq-r2', 'sq-r3')",
      )
      .run();
    const exactSq = childDemandByRootOf(sdb, sqMs, {}, { limit: 10, maxRunningIds: 3 });
    expect(exactSq.isTruncated).toBeUndefined();
    const sqRr = exactSq.items.find((i) => i.rootExecutionId === "sq-rr");
    expect(sqRr?.runningExecutionIds).toHaveLength(3);
    expect("oldestQueuedAt" in (sqRr as object)).toBe(false);
    const truncSq = childDemandByRootOf(sdb, sqMs, {}, { limit: 10, maxRunningIds: 2 });
    expect(truncSq.isTruncated).toBe(true);
    expect(
      truncSq.items.find((i) => i.rootExecutionId === "sq-rr")?.runningExecutionIds,
    ).toHaveLength(2);

    // sqlite-wake-queues.ts limit: 0 with 1 row has no next cursor
    await sq.rootQueue.enqueue(queuedRoot("sq-one", { tenantId: "t", queuedAt: sqNow }));
    expect(waitingPageOf(sdb, WakeRefusalKind.QueuedRoot, sqMs, { query: {}, limit: 0 })).toEqual({
      items: [],
    });
    expect(waitingPageOf(sdb, WakeRefusalKind.QueuedRoot, sqMs, { query: {}, limit: 1 })).toEqual({
      items: [expect.objectContaining({ rowId: "sq-one" })],
    });

    // sqlite-wake-refusals.ts kept branch updates row_version to the new version
    sdb
      .prepare(
        `INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released)
         VALUES ('t', 'lr', 'h', 1, ?, 0)`,
      )
      .run(sqMs + 60_000);
    expect(
      refusedOn(
        sdb,
        {
          kind: WakeRefusalKind.Root,
          tenantId: "t",
          rowId: "lr",
          rootExecutionId: "lr",
          application: "app",
          version: "1",
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        sqMs,
      ),
    ).toBe(true);
    sdb
      .prepare(
        "UPDATE execution_leases SET lease_epoch = 2 WHERE tenant_id = 't' AND root_execution_id = 'lr'",
      )
      .run();
    expect(
      refusedOn(
        sdb,
        {
          kind: WakeRefusalKind.Root,
          tenantId: "t",
          rowId: "lr",
          rootExecutionId: "lr",
          application: "app",
          version: "2",
          versionBefore: "1",
          reason: WakeRefusalReason.Failed,
          wait: REFUSED_BY_FAILURE,
        },
        sqMs + 100,
      ),
    ).toBe(true);
    const updatedRow = sdb
      .prepare(
        "SELECT row_version, refused_at FROM agboss_wake_refusals WHERE tenant_id = 't' AND kind = 'root' AND row_id = 'lr'",
      )
      .get() as { row_version: string; refused_at: number };
    expect(updatedRow.row_version).toBe("2");
    expect(updatedRow.refused_at).toBe(sqMs);

    // --- cluster-demand-gauges.ts ---
    const gMap = new Map<string, ObservableGauge>();
    const gMeter = asFixture<Meter>({
      createObservableGauge: (name: string) => {
        const g = asFixture<ObservableGauge>({ name });
        gMap.set(name, g);
        return g;
      },
    });
    const gObs: { name: string; value: number }[] = [];
    const gResult = asFixture<Parameters<ReturnType<typeof demandGaugesOf>["callback"]>[0]>({
      observe: (g: ObservableGauge, value: number) => {
        gObs.push({ name: String((g as { name?: string }).name), value });
      },
    });
    const gWarn = vi.fn();
    const gReg = demandGaugesOf(gMeter, {
      demand: () =>
        Promise.resolve({
          unleasedRunningRoots: 0,
          unfinishedMoves: 0,
          queuedRoots: 0,
          queuedChildren: 0,
          unleasedRunningChildren: 0,
          duePauseActions: 0,
          dueHoldActions: 0,
          dueSchedules: 4,
          unfinishedErasures: 0,
          totalWakeDemand: 4,
          isTruncated: true,
        }),
      refused: () => Promise.resolve(undefined as never),
      unclaimable: () => Promise.resolve(undefined),
      log: { ...silentLog, warn: gWarn },
    });
    await gReg.callback(gResult);
    expect(gObs.find((o) => o.name === "agboss.cluster.schedules.due")?.value).toBe(4);
    expect(gWarn).toHaveBeenCalledWith(
      "metrics.wake-demand-truncated",
      "the wake demand scan reached childDemandMaxRoots: totalWakeDemand is fail-closed (>= 1) — raise childDemandMaxRoots or investigate backlog",
    );
    expect(gObs.some((o) => o.name === "agboss.cluster.roots.unclaimable")).toBe(false);
    expect(gObs.some((o) => o.name === "agboss.cluster.work.refused")).toBe(false);
    expect(gWarn).toHaveBeenCalledTimes(1);
    expect(seconds(1)).toBe(1000);
  });

  it("kills remaining unleased-roots mutants: gauges, wake-refuser, waiting-look, sqlite/memory demand, wake queues, refusals", async () => {
    // --- cluster-demand-gauges: demand undefined, unclaimable undefined, isTruncated toggle ---
    const makeGaugeFixture = () => {
      const warn = vi.fn();
      const meter = asFixture<Meter>({
        createObservableGauge: (name: string) => asFixture<ObservableGauge>({ name }),
      });
      const result = asFixture<Parameters<ReturnType<typeof demandGaugesOf>["callback"]>[0]>({
        observe: () => undefined,
      });
      return { warn, meter, result };
    };
    const noDemand = makeGaugeFixture();
    await demandGaugesOf(noDemand.meter, { log: { ...silentLog, warn: noDemand.warn } }).callback(
      noDemand.result,
    );
    expect(noDemand.warn).not.toHaveBeenCalled();

    const trunc = makeGaugeFixture();
    let isTruncated = false;
    const truncReg = demandGaugesOf(trunc.meter, {
      demand: () =>
        Promise.resolve({
          unleasedRunningRoots: 0,
          unfinishedMoves: 0,
          queuedRoots: 0,
          queuedChildren: 0,
          unleasedRunningChildren: 0,
          duePauseActions: 0,
          dueHoldActions: 0,
          dueSchedules: 0,
          unfinishedErasures: 0,
          totalWakeDemand: 0,
          ...(isTruncated ? { isTruncated: true as const } : {}),
        }),
      log: { ...silentLog, warn: trunc.warn },
    });
    await truncReg.callback(trunc.result);
    expect(trunc.warn).not.toHaveBeenCalled();
    isTruncated = true;
    await truncReg.callback(trunc.result);
    expect(trunc.warn).toHaveBeenCalledTimes(1);
    isTruncated = false;
    await truncReg.callback(trunc.result);
    expect(trunc.warn).toHaveBeenCalledTimes(1);
    isTruncated = true;
    await truncReg.callback(trunc.result);
    expect(trunc.warn).toHaveBeenCalledTimes(2);

    // --- wake-refuser: optional wakeVersionOf / refuseWake absent must not log warning ---
    const refWarn = vi.fn();
    const optionalRefuser = wakeRefuserOf(
      asFixture<RefusalStore>({}),
      asFixture<OwnBuild>({ application: "shop", ref: { buildId: "b1", buildSequence: 1 } }),
      { ...silentLog, warn: refWarn },
    );
    const refRow = {
      kind: WakeRefusalKind.Root,
      tenantId: "t",
      rowId: "r1",
      rootExecutionId: "r1",
    };
    expect(await optionalRefuser.seen(refRow)).toBeUndefined();
    await optionalRefuser.leftByBuild(refRow, "1", WakeRefusalReason.Incompatible);
    expect(refWarn).not.toHaveBeenCalled();

    // --- waiting-look: sweep at exact boundary & missing codecBlocked ---
    const startDate = new Date(TEST_START);
    const lookClock = new VirtualClock(startDate);
    const sweepWakeRefusals = vi.fn(() => Promise.resolve());
    const look = waitingLookOf(
      asFixture<WaitingSources>({
        infrastructure: {
          clock: lookClock,
          rootQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
            codecBlocked: undefined,
          },
          childQueue: {
            findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
          },
          payloadCodec: {
            encode: (v: unknown) => v,
            decode: (v: unknown) => v,
            keyId: "k1",
          },
        },
        own: {
          application: "shop",
          ref: { buildId: "b1", buildSequence: 1 },
          snapshot: { workflows: {} },
          clock: lookClock,
          records: { listBuilds: () => Promise.resolve([]) },
          refreshedRank: () => Promise.resolve(1),
        },
        leases: {
          sweepWakeRefusals,
          findWaitingRows: () => Promise.resolve({ items: [] }),
        },
        refuser: { blockedHere: vi.fn(), leftByBuild: vi.fn() },
        claims: {},
        workflows: new Set(["wf"]),
        recipients: () => [],
        signal: new AbortController().signal,
      }),
    );
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(1);
    await lookClock.advance(ms(10 * 60_000));
    await look.run();
    expect(sweepWakeRefusals).toHaveBeenCalledTimes(2);

    // --- InMemoryChildExecutionQueueRepository.claimsFairly ---
    expect(InMemoryChildExecutionQueueRepository.claimsFairly).toBe(true);

    // --- in-memory-demand: record with no statusTransitions does not throw ---
    const mem = makeInMemory();
    const memDb = mem.db;
    const memClock = mem.clock;
    await seedRoot(
      {
        records: mem.records,
        rootQueue: mem.rootQueue,
        childQueue: mem.childQueue,
        leases: mem.leases,
        pausedExecutions: mem.pauses,
      },
      { runId: "no-trans", status: ExecutionRecordStatus.Running },
    );
    expect(unleasedRootsIn(memDb, memClock.now(), { workflows: ["wf"] }).unfinishedMoves).toBe(0);

    // --- in-memory-split-demand: limit 0 returns empty items ---
    expect(childDemandByRootIn(memDb, memClock.now(), {}, { limit: 0 })).toStrictEqual({
      items: [],
    });

    // --- in-memory-wake-queues: pauseRows undefined, non-due mailbox, !isTold ---
    expect(
      waitingIn(memDb, WakeRefusalKind.Notice, memClock.now(), { workflows: ["wf"] }),
    ).toStrictEqual([]);
    const dueBox: StoredMailbox = asFixture<StoredMailbox>({
      tenantId: "t",
      pauseId: "p-not-due",
      recipient: "r1",
      delivered: 0,
      notices: [{}],
      nextAttemptAt: new Date(memClock.now().getTime() + 60_000),
      status: "pending",
    });
    const dueBoxNow: StoredMailbox = asFixture<StoredMailbox>({
      tenantId: "t",
      pauseId: "p-orphan",
      recipient: "r2",
      delivered: 0,
      notices: [{}],
      nextAttemptAt: new Date(memClock.now().getTime() - 1_000),
      status: "pending",
    });
    memDb.pauseRows = {
      hasOpen: () => false,
      pauses: () => [],
      mailboxes: () => [dueBox, dueBoxNow],
    };
    expect(
      waitingIn(memDb, WakeRefusalKind.Notice, memClock.now(), { buildId: "b1" }),
    ).toStrictEqual([]);

    // --- in-memory-wake-refusals: build undefined in hasRank ---
    memDb.wakeRefusals.set("k-nobuild", {
      kind: WakeRefusalKind.Root,
      tenantId: "t",
      rowId: "r-nb",
      rootExecutionId: "r-nb",
      application: "shop",
      version: "1",
      reason: WakeRefusalReason.Failed,
      attempts: 1,
      nextAttemptAt: memClock.now().getTime() + 60_000,
      build: undefined,
    });
    expect(
      isRefused(
        memDb,
        {
          kind: WakeRefusalKind.Root,
          tenantId: "t",
          rowId: "r-nb",
        },
        { buildId: "b1" },
        memClock.now(),
      ),
    ).toBe(false);

    // --- sqlite-split-demand-roots: missing fence row (both workflows undefined and defined) ---
    // --- sqlite-split-demand: limit 0 returns empty items ---
    const { conn, clock: sqClock } = makeSqlite();
    expect(
      childDemandRootsOf(
        conn.database,
        sqClock.now().getTime(),
        [{ tenantId: "t", rootExecutionId: "missing-root" }],
        {},
      ),
    ).toStrictEqual([
      {
        tenantId: "t",
        rootExecutionId: "missing-root",
        acceptsQueuedChildren: true,
        isRunning: false,
      },
    ]);
    expect(
      childDemandRootsOf(
        conn.database,
        sqClock.now().getTime(),
        [{ tenantId: "t", rootExecutionId: "missing-root" }],
        { workflows: ["wf"] },
      ),
    ).toStrictEqual([
      {
        tenantId: "t",
        rootExecutionId: "missing-root",
        acceptsQueuedChildren: false,
        isRunning: false,
      },
    ]);
    expect(
      childDemandByRootOf(conn.database, sqClock.now().getTime(), {}, { limit: 0 }),
    ).toStrictEqual({ items: [] });
  });
});
