/**
 * Targeted behavioral tests closing surviving/uncovered mutants in the `ledger-retention` shard (#1366, #1689, #1876, #1890).
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedCompletion, guardedSave } from "../../src/app/file-save-guard.js";
import { rawSaverOf } from "../../src/application/erasure-stores.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import { tenantOfRetrieval } from "../../src/components/rag-scope.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { finishedTreeOf } from "../../src/infrastructure/ended-tree.js";
import {
  endedTreeExpiries,
  endedTreesExpiry,
  fenceRowsExpiry,
  type EndedTreeSources,
} from "../../src/infrastructure/ended-tree-gc.js";
import { forgottenCollected, notOursOf, ownHeld } from "../../src/infrastructure/ended-tree-own.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { livingMarks } from "../../src/infrastructure/fence-mark.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { inMemoryTurnStoreOf } from "../../src/infrastructure/in-memory-answer-guard.js";
import { deleteInMemoryEndedTrees } from "../../src/infrastructure/in-memory-ended-tree-gc.js";
import { deleteInMemoryCollectableFences } from "../../src/infrastructure/in-memory-fence-gc.js";
import { outboundCallRows } from "../../src/infrastructure/in-memory-tree-probe.js";
import {
  isRealDirectory,
  localDiskErasing,
  localDiskProbing,
  markOwnerFile,
  OWNERS_DIR,
  readRegularFile,
  removeOwnerIndex,
  removeStoredFile,
} from "../../src/infrastructure/local-disk-erase.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import { historyExpiry } from "../../src/infrastructure/retention-history.js";
import { RetentionLook } from "../../src/infrastructure/retention-look.js";
import { deleteEndedTrees } from "../../src/infrastructure/sqlite/sqlite-ended-tree-gc.js";
import { deleteCollectableFences } from "../../src/infrastructure/sqlite/sqlite-fence-gc.js";
import {
  settledPage,
  type MarkedRow,
} from "../../src/infrastructure/sqlite/sqlite-fence-gc-rows.js";
import {
  markFenceCollected,
  settleFenceCollected,
} from "../../src/infrastructure/sqlite/sqlite-fence-marks.js";
import { closedUnused } from "../../src/infrastructure/sqlite/sqlite-unused-id.js";
import { heldTreesOf } from "../../src/infrastructure/tree-data-probe.js";
import {
  CLOSED_UNUSED,
  isTreeGone,
  ROW_SWEPT,
  TreeGone,
} from "../../src/infrastructure/tree-gone.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { fileOf, NINE } from "../../src/testing/contracts/file-contract-support.js";
import { days, hours, ms, seconds, Ttl } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { testFrame } from "../helpers/frame.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import type { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import type { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import type { RetentionSources } from "../../src/infrastructure/retention-sweep.js";
import type { TurnStore } from "../../src/turns/index.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import type { ResolvedSettings } from "../../src/storage/settings.js";

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-ret-gap-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("tree-gone constants and isTreeGone", () => {
  it("uses negative sentinel tokens and checks Erased/Collected", async () => {
    expect(CLOSED_UNUSED).toBe(-1);
    expect(ROW_SWEPT).toBe(-2);

    const calls: { tenantId: string; executionId: string }[] = [];
    const check = async (value: TreeGone | undefined) =>
      isTreeGone(
        {
          treeGoneOf: (exec) => {
            calls.push(exec);
            return Promise.resolve(value);
          },
        },
        { tenantId: "acme", ownerId: "root-1" },
      );

    expect(await check(TreeGone.Erased)).toBe(true);
    expect(await check(TreeGone.Collected)).toBe(true);
    expect(await check(TreeGone.Collecting)).toBe(false);
    expect(await check(undefined)).toBe(false);
    expect(calls[0]).toEqual({ tenantId: "acme", executionId: "root-1" });
  });
});

describe("fence-mark window", () => {
  it("spans twice the execution lease on each side of now", () => {
    expect(livingMarks(1_000_000)).toEqual({
      from: 1_000_000 - EXECUTION_LEASE * 2,
      to: 1_000_000 + EXECUTION_LEASE * 2,
    });
  });
});

describe("file-save-guard", () => {
  it("guardedSave refuses erased trees naming tenant, root and saveFile, and tolerates missing metadata while collecting", async () => {
    const deleted: unknown[] = [];
    const file = fileOf({ tenantId: "acme", ownerId: "root-1", fileId: "f-1", createdAt: NINE });

    const error = await guardedSave(
      { treeGoneOf: () => Promise.resolve(TreeGone.Erased) },
      {
        findMetadata: () => Promise.resolve(undefined),
        deleteFile: (f) => {
          deleted.push(f);
          return Promise.resolve();
        },
      },
      file,
      () => undefined,
    ).catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(ExecutionError.Erased);
    expect(error).toMatchObject({
      tenantId: "acme",
      rootExecutionId: "root-1",
      effect: "saveFile",
    });
    expect(deleted).toHaveLength(1);

    deleted.length = 0;
    const collectingError = await guardedSave(
      { treeGoneOf: () => Promise.resolve(TreeGone.Collecting) },
      {
        findMetadata: () => Promise.resolve(undefined),
        deleteFile: (f) => {
          deleted.push(f);
          return Promise.resolve();
        },
      },
      file,
      () => undefined,
    ).catch((thrown: unknown) => thrown);
    expect(collectingError).toBeInstanceOf(ExecutionError.Erased);
    expect(deleted).toHaveLength(0);
  });

  it("guardedCompletion deletes only when the tree is erased or collected", async () => {
    const deleted: unknown[] = [];
    const asked: unknown[] = [];
    const mark = vi.fn();

    await guardedCompletion(
      {
        treeGoneOf: (exec) => {
          asked.push(exec);
          return Promise.resolve(undefined);
        },
      },
      {
        deleteByOwner: (owner) => {
          deleted.push(owner);
          return Promise.resolve();
        },
      },
      { tenantId: "acme", ownerId: "r-live" },
      mark,
    );
    expect(mark).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual([]);
    expect(asked).toEqual([{ tenantId: "acme", executionId: "r-live" }]);

    await guardedCompletion(
      { treeGoneOf: () => Promise.resolve(TreeGone.Erased) },
      {
        deleteByOwner: (owner) => {
          deleted.push(owner);
          return Promise.resolve();
        },
      },
      { tenantId: "acme", ownerId: "r-gone" },
      mark,
    );
    expect(mark).toHaveBeenCalledTimes(2);
    expect(deleted).toEqual([{ tenantId: "acme", ownerId: "r-gone" }]);
  });
});

describe("erasure-stores", () => {
  it("unwraps only the checkpointer key", () => {
    const other = { id: "other" };
    const saver = asFixture<Parameters<typeof rawSaverOf>[0]>({ id: "saver" });
    const surface = Object.fromEntries([
      ["pausedExecutions", other],
      ["records", other],
      ["executionTrees", other],
      ["checkpointer", saver],
      ["meshRequests", other],
      ["a2aTasks", other],
      ["a2aFiles", other],
      ["a2aDirectMessages", other],
      ["executionHistory", other],
      ["childQueue", other],
      ["rootQueue", other],
      ["reflectionRollups", other],
      ["fencedEffects", other],
      ["outboundCalls", other],
      ["executionStreams", other],
      ["schedules", other],
      ["experiments", other],
      ["auditLog", other],
    ]);
    const loaded = retentionSourcesOf(
      asFixture<Infrastructure>({
        ...surface,
        clock: new VirtualClock(),
        executionLeases: {},
      }),
      asFixture<AssembledApplication>({
        name: "app",
        workflows: [],
        schedules: [],
        endpoints: [],
        componentOptions: ComponentOptions.none,
        pauseRecordRetention: hours(1),
        auditLogRetention: hours(1),
        ledgerEntryRetention: hours(1),
        executionRecordRetention: hours(1),
      }),
    );
    expect(loaded.endedTrees?.stores?.records).toBe(other);
    expect(loaded.endedTrees?.stores?.checkpointer).toBe(saver);
  });
});

describe("rag-scope tenantOfRetrieval", () => {
  it("returns empty string outside a frame and the tenant inside one", async () => {
    expect(tenantOfRetrieval()).toBe("");
    expect(await runInFrame(testFrame(), () => Promise.resolve(tenantOfRetrieval()))).toBe(
      "default",
    );
  });
});

describe("ended-tree finishedTreeOf", () => {
  const endedRecords = asFixture<Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">>({
    findByTenantIdAndRunId: () => Promise.resolve({ status: ExecutionRecordStatus.Answered }),
  });

  it("returns true when pauses store is absent, false when Pending or Resolved exists, true when only Taken", async () => {
    const tree = { tenantId: "t", rootExecutionId: "r" };
    expect(await finishedTreeOf(endedRecords, undefined)(tree)).toBe(true);
    for (const status of [PauseStatus.Pending, PauseStatus.Resolved]) {
      const pauses = {
        findAllByTenantIdAndRootExecutionId: () => Promise.resolve([{ status }] as never),
      };
      expect(await finishedTreeOf(endedRecords, pauses)(tree)).toBe(false);
    }
    const closed = {
      findAllByTenantIdAndRootExecutionId: () =>
        Promise.resolve([{ status: PauseStatus.Taken }] as never),
    };
    expect(await finishedTreeOf(endedRecords, closed)(tree)).toBe(true);
  });
});

describe("retention-history", () => {
  it("calls deleteExpired with cutoff only when executionRecordRetention is undefined even with historyTtls", async () => {
    const deleteExpired = vi.fn(() => Promise.resolve(0));
    const expiry = historyExpiry(
      asFixture<RetentionSources>({
        executionHistory: asFixture<ExecutionHistoryRepository>({ deleteExpired }),
        executionRecordRetention: undefined,
        historyTtls: new Map([["wf", hours(1)]]),
      }),
    );
    await expiry.remove?.(NINE);
    expect(deleteExpired.mock.calls).toEqual([[NINE]]);
  });
});

describe("retention-look", () => {
  it("reports rejections and clears the in-flight promise so a later look runs again", async () => {
    const failed = vi.fn();
    const deleteByResolvedAtBefore = vi.fn(() => Promise.reject(new Error("boom")));
    const sources = asFixture<ConstructorParameters<typeof RetentionLook>[0]>({
      clock: { now: () => NINE },
      pauses: {
        setAsideStaleNoticesBefore: () => Promise.resolve([]),
        deleteByResolvedAtBefore,
      },
      pauseRecordRetention: hours(1),
      get expiries() {
        throw new Error("boom-top");
      },
    });
    const look = new RetentionLook(sources, failed);

    look.start();
    await look.settled();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(String(failed.mock.calls[0]?.[0])).toContain(
      "the rows past their retention could not be removed: Error: boom-top",
    );

    look.start();
    await look.settled();
    expect(failed).toHaveBeenCalledTimes(2);
  });
});

describe("tree-data-probe heldTreesOf", () => {
  it("stops early when every tree is already held and defaults isOver to false", async () => {
    const second = vi.fn(() => Promise.resolve(false));
    const stores = {
      first: { holdsDataOf: () => Promise.resolve(true) },
      second: { holdsDataOf: second },
    };
    const answers = await heldTreesOf(stores, [
      { tenantId: "t", rootExecutionId: "r1", executionIds: [] },
    ]);
    expect(answers).toEqual([true]);
    expect(second).not.toHaveBeenCalled();
  });
});

describe("ended-tree-own", () => {
  const mkSources = (overrides: Partial<EndedTreeSources> = {}): EndedTreeSources => ({
    leases: { deleteEndedTreeMetadataBefore: () => Promise.resolve([]) },
    isEnded: () => Promise.resolve(true),
    isOwn: () => Promise.resolve(true),
    horizon: days(1),
    ...overrides,
  });

  it("ownHeld skips ask when no tree is ours, respects isUnused, and stops when ask returns a short page", async () => {
    const sources = mkSources({ isOwn: () => Promise.resolve(false) });
    const ask = vi.fn(() => Promise.resolve([false]));

    const none = await ownHeld(
      sources,
      ask,
    )([{ tenantId: "t", rootExecutionId: "r1", executionIds: [] }]);
    expect(none).toEqual([true]);
    expect(ask).not.toHaveBeenCalled();
    expect(notOursOf(sources, "fences").taken()).toBe(1);

    const unused = await ownHeld(
      sources,
      ask,
    )([{ tenantId: "t", rootExecutionId: "r2", executionIds: [], isUnused: true }]);
    expect(unused).toEqual([false]);
    expect(ask).toHaveBeenCalledTimes(1);

    const shortSources = mkSources({ isOwn: () => Promise.resolve(true) });
    const shortAsk = vi.fn(() => Promise.resolve([false]));
    const short = await ownHeld(
      shortSources,
      shortAsk,
    )([
      { tenantId: "t", rootExecutionId: "r1", executionIds: [] },
      { tenantId: "t", rootExecutionId: "r2", executionIds: [] },
    ]);
    expect(short).toEqual([false]);
  });

  it("forgottenCollected skips without application, pages with after, and forgets only Collected trees", async () => {
    await forgottenCollected(mkSources());

    const forgetExecutionBuilds = vi.fn(() => Promise.resolve(1));
    const unrecordedBuilds = vi
      .fn()
      .mockResolvedValueOnce({
        items: [
          { tenantId: "t", rootExecutionId: "c1" },
          { tenantId: "t", rootExecutionId: "live" },
        ],
        next: "cursor-1",
      })
      .mockResolvedValueOnce({
        items: [{ tenantId: "t", rootExecutionId: "other" }],
        next: undefined,
      });
    const sources = mkSources({
      application: "shop",
      builds: { forgetExecutionBuilds, unrecordedBuilds },
      leases: {
        deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
        treeGoneOf: ({ executionId }) =>
          Promise.resolve(executionId === "c1" ? TreeGone.Collected : undefined),
      },
    });

    await forgottenCollected(sources);
    expect(unrecordedBuilds).toHaveBeenNthCalledWith(1, {
      application: "shop",
      limit: 1000,
      after: undefined,
    });
    expect(forgetExecutionBuilds).toHaveBeenCalledWith([{ tenantId: "t", rootExecutionId: "c1" }]);

    await forgottenCollected(sources);
    expect(unrecordedBuilds).toHaveBeenNthCalledWith(2, {
      application: "shop",
      limit: 1000,
      after: "cursor-1",
    });
    expect(forgetExecutionBuilds).toHaveBeenCalledTimes(1);
  });
});

describe("ended-tree-gc", () => {
  it("yields every 50 checks, keeps leases/fences counters separate, and only forgets builds when fence GC is absent", async () => {
    const forgetExecutionBuilds = vi.fn(() => Promise.resolve(1));
    const sources: EndedTreeSources = {
      leases: {
        deleteEndedTreeMetadataBefore: async (_cutoff, _limit, isEnded) => {
          for (let i = 0; i < 51; i += 1) {
            await isEnded({ tenantId: "t", rootExecutionId: `r-${String(i)}` });
          }
          return [{ tenantId: "t", rootExecutionId: "r-0" }];
        },
      },
      builds: { forgetExecutionBuilds },
      isEnded: (_tree, notOurs) => {
        notOurs?.();
        return Promise.resolve(true);
      },
      isOwn: () => Promise.resolve(true),
      horizon: days(1),
    };
    const expiry = endedTreesExpiry({ endedTrees: sources });
    await expiry.remove?.(NINE);
    expect(expiry.notOurs?.()).toBe(51);
    expect(notOursOf(sources, "fences").taken()).toBe(0);
    expect(forgetExecutionBuilds).toHaveBeenCalledWith([{ tenantId: "t", rootExecutionId: "r-0" }]);

    // with fence GC present, endedTreesExpiry does not forget builds
    forgetExecutionBuilds.mockClear();
    const withFence: EndedTreeSources = {
      ...sources,
      leases: {
        ...sources.leases,
        deleteCollectableFencesBefore: () => Promise.resolve([]),
      },
    };
    await endedTreesExpiry({ endedTrees: withFence }).remove?.(NINE);
    expect(forgetExecutionBuilds).not.toHaveBeenCalled();
  });

  it("caches held verdicts up to 100 trees, drops expired ones, and handles short answers and single blocker logs", async () => {
    const warn = vi.fn();
    const blocked: EndedTreeSources = {
      leases: {
        deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
        deleteCollectableFencesBefore: () => Promise.resolve([]),
      },
      isEnded: () => Promise.resolve(true),
      isOwn: () => Promise.resolve(true),
      horizon: days(1),
      stores: { broken: {} },
    };
    const blockedExpiry = fenceRowsExpiry({
      endedTrees: blocked,
      log: asFixture<FrameworkLog>({ warn }),
    });
    await blockedExpiry.remove?.(NINE);
    await blockedExpiry.remove?.(NINE);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toBe("retention.fence-gc-blocked-by-store");

    let calls = 0;
    const sources: EndedTreeSources = {
      leases: {
        deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
        deleteCollectableFencesBefore: async (_cutoff, _limit, holdsData) => {
          calls += 1;
          if (calls === 1) {
            const batch = Array.from({ length: 101 }, (_, i) => ({
              tenantId: "t",
              rootExecutionId: `r-${String(i)}`,
              executionIds: [],
            }));
            const answers = await holdsData(batch);
            expect(answers).toHaveLength(101);
          } else if (calls === 2) {
            // r-0 was evicted because cap is 100; r-1 is still cached
            const answers = await holdsData([
              { tenantId: "t", rootExecutionId: "r-1", executionIds: [] },
            ]);
            expect(answers).toEqual([true]);
          } else if (calls === 3) {
            // r-0 must be re-asked
            await holdsData([{ tenantId: "t", rootExecutionId: "r-0", executionIds: [] }]);
          }
          return [];
        },
      },
      isEnded: () => Promise.resolve(true),
      isOwn: () => Promise.resolve(true),
      horizon: days(1),
      stores: {
        s: {
          holdsDataOf: () => Promise.resolve(true),
          holdsDataOfEach: (trees: readonly unknown[]) => Promise.resolve(trees.map(() => true)),
        },
      },
    };
    const expiry = endedTreeExpiries({ endedTrees: sources })[1];
    await expiry?.remove?.(NINE);
    await expiry?.remove?.(NINE);
    await expiry?.remove?.(new Date(NINE.getTime() + days(2)));
    expect(calls).toBe(3);
  });
});

describe("retention-sources", () => {
  it("builds threadTtls, endedTrees forever set and horizon, fileOwnerIsLive, fileOwnerIsGone, and expiries", async () => {
    const markOwnerCompleted = vi.fn(() => Promise.resolve());
    const deleteExpiredBefore = vi.fn(() => Promise.resolve(0));
    const deleteFiresBefore = vi.fn(() => Promise.resolve(0));
    const deleteExpBefore = vi.fn(() => Promise.resolve(0));
    const deleteReflBefore = vi.fn(() => Promise.resolve(0));
    const treeGoneOf = vi.fn(() => Promise.resolve(TreeGone.Erased));
    const findByTenantIdAndRunId = vi.fn();
    const findTask = vi.fn();
    const findRoot = vi.fn();
    const executionBuild = vi.fn(() => Promise.resolve({ application: "shop" }));
    const clock = new VirtualClock(NINE);
    class ScheduleStub {
      readonly kind = "schedule";
    }
    const sources = retentionSourcesOf(
      asFixture<Infrastructure>({
        clock,
        records: {
          findByTenantIdAndRunId,
          builds: { executionBuild },
        },
        pausedExecutions: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
        executionLeases: { treeGoneOf },
        rootQueue: {
          findByTenantIdAndExecutionId: findRoot,
          deleteExpiredBefore,
        },
        schedules: {
          findReservedRoots: () => Promise.resolve(["reserved-1"]),
          deleteFiresBefore,
        },
        experiments: { deleteExpiredBefore: deleteExpBefore },
        reflectionRollups: { deleteExpiredBefore: deleteReflBefore },
        a2aFiles: {
          markOwnerCompleted,
          deleteOrphans: async ({
            isLive,
          }: {
            isLive: (owner: { tenantId: string; ownerId: string }) => Promise<boolean>;
          }) => {
            findByTenantIdAndRunId
              .mockResolvedValueOnce({
                workflow: "wf-timed",
                status: ExecutionRecordStatus.Answered,
              })
              .mockResolvedValueOnce({
                workflow: "wf-timed",
                status: ExecutionRecordStatus.Answered,
              });
            expect(await isLive({ tenantId: "t", ownerId: "o-done" })).toBe(true);
            expect(markOwnerCompleted).toHaveBeenCalledWith({
              tenantId: "t",
              ownerId: "o-done",
              workflow: "wf-timed",
              completedAt: NINE,
            });
            markOwnerCompleted.mockClear();
            findByTenantIdAndRunId
              .mockResolvedValueOnce({
                workflow: "wf-timed",
                status: ExecutionRecordStatus.Running,
              })
              .mockResolvedValueOnce({
                workflow: "wf-timed",
                status: ExecutionRecordStatus.Running,
              });
            expect(await isLive({ tenantId: "t", ownerId: "o-run" })).toBe(true);
            expect(markOwnerCompleted).not.toHaveBeenCalled();
            findByTenantIdAndRunId.mockResolvedValueOnce(undefined);
            findTask.mockResolvedValueOnce({ taskId: "o-task" });
            expect(await isLive({ tenantId: "t", ownerId: "o-task" })).toBe(true);
            findByTenantIdAndRunId.mockResolvedValueOnce(undefined);
            findTask.mockResolvedValueOnce(undefined);
            findRoot.mockResolvedValueOnce({ status: ExecutionRecordStatus.Queued });
            expect(await isLive({ tenantId: "t", ownerId: "o-queued" })).toBe(true);
            findByTenantIdAndRunId.mockRejectedValueOnce(new Error("down"));
            expect(await isLive({ tenantId: "t", ownerId: "o-err" })).toBe(true);
            return 0;
          },
          deleteExpired: () => Promise.resolve(0),
          deleteCompletedOfGoneOwners: () => Promise.resolve(0),
        },
        a2aTasks: { findById: findTask },
        checkpointer: {},
      }),
      asFixture<AssembledApplication>({
        name: "shop",
        workflows: [
          {
            config: { name: "wf-forever" },
            memories: { threadTtl: Ttl.Forever },
            graph: { type: "wf-forever" },
          },
          {
            config: { name: "wf-none" },
            memories: { threadTtl: Ttl.None },
            graph: { type: "wf-none" },
          },
          {
            config: { name: "wf-timed" },
            memories: { threadTtl: hours(6) },
            graph: { type: "wf-timed" },
          },
          { config: { name: "wf-undef" }, graph: { type: "wf-undef" } },
        ],
        schedules: [ScheduleStub],
        endpoints: [],
        componentOptions: ComponentOptions.none,
        pauseRecordRetention: seconds(10),
        auditLogRetention: hours(1),
        ledgerEntryRetention: hours(1),
        executionRecordRetention: hours(1),
      }),
    );

    expect(sources.threadTtls?.has("wf-forever")).toBe(false);
    expect(sources.threadTtls?.has("wf-undef")).toBe(false);
    expect(sources.threadTtls?.get("wf-timed")).toBe(hours(6));
    expect(sources.endedTrees?.horizon).toBe(hours(6));

    // forever workflow is never ended
    findByTenantIdAndRunId.mockResolvedValueOnce({
      workflow: "wf-forever",
      status: ExecutionRecordStatus.Answered,
    });
    expect(await sources.endedTrees?.isEnded({ tenantId: "t", rootExecutionId: "r1" })).toBe(false);

    // file expiry delegates to isLive/isGone
    const filesExpiry = (sources.expiries ?? []).at(-1);
    expect(filesExpiry).toBeDefined();
    await filesExpiry?.remove?.(NINE);

    // call each expiry closure
    const checkRetentionExpiries = async () => {
      const byName = new Map((sources.expiries ?? []).map((e) => [e.what, e]));
      await byName.get("the ended roots of the root queue")?.remove?.(NINE);
      expect(deleteExpiredBefore).toHaveBeenCalledWith(NINE, ["reserved-1"]);
      await byName.get("the fired slots of the schedules")?.remove?.(NINE);
      expect(deleteFiresBefore).toHaveBeenCalledWith("shop", NINE);
      await byName.get("the ended experiments")?.remove?.(NINE);
      expect(deleteExpBefore).toHaveBeenCalledWith(NINE);
      await byName.get("the expired reflection rollups and samples")?.remove?.(NINE);
      expect(deleteReflBefore).toHaveBeenCalledWith(NINE, 500);
    };
    await checkRetentionExpiries();
  });
});

describe("in-memory-answer-guard", () => {
  it("refuses appendPauseAnswer and markNotTaken on erased trees with savePauseAnswer", async () => {
    const db = new InMemoryDatabase();
    db.treeFences.set("t\u0000r-erased", { erasedAt: 100 });
    const store = inMemoryTurnStoreOf(db, new VirtualClock(NINE), new RandomIdGenerator());

    const appendErr = await store
      .appendPauseAnswer(
        asFixture<Parameters<TurnStore["appendPauseAnswer"]>[0]>({
          tenantId: "t",
          rootExecutionId: "r-erased",
        }),
      )
      .catch((thrown: unknown) => thrown);
    const markErr = await store
      .markNotTaken(
        asFixture<Parameters<TurnStore["markNotTaken"]>[0]>({
          tenantId: "t",
          rootExecutionId: "r-erased",
        }),
      )
      .catch((thrown: unknown) => thrown);

    expect(appendErr).toBeInstanceOf(ExecutionError.Erased);
    expect(appendErr).toMatchObject({ effect: "savePauseAnswer" });
    expect(markErr).toBeInstanceOf(ExecutionError.Erased);
    expect(markErr).toMatchObject({ effect: "savePauseAnswer" });
  });
});

describe("in-memory-tree-probe outboundCallRows", () => {
  it("skips only non-erased emptied calls with undoState and no expiry", () => {
    const db = new InMemoryDatabase();
    const base = {
      tenantId: "t",
      rootExecutionId: "r1",
      idempotencyKey: "k",
      name: "n",
      target: "tgt",
      operation: "op",
      status: OutboundCallStatus.Completed,
      attempt: 1,
      createdAt: NINE.toISOString(),
      updatedAt: NINE.toISOString(),
      undoState: EffectUndoState.Begun,
    };
    db.outboundCalls.set(
      "emptied",
      asFixture<OutboundCallRecord>({ ...base, request: "", result: undefined }),
    );
    db.outboundCalls.set(
      "erased",
      asFixture<OutboundCallRecord>({ ...base, request: "", result: undefined }),
    );
    db.outboundCallScopes.set("erased", { isErased: true });
    db.outboundCalls.set(
      "expiring",
      asFixture<OutboundCallRecord>({ ...base, request: "", result: undefined }),
    );
    db.outboundCallExpiries.set("expiring", 1000);
    db.outboundCalls.set(
      "no-undo",
      asFixture<OutboundCallRecord>({ ...base, request: "", undoState: undefined }),
    );

    const rows = [...outboundCallRows(db)];
    expect(rows).toHaveLength(3);
  });
});

describe("in-memory ended-tree GC and fence GC", () => {
  it("keeps queued roots and retired leases, and stops fence GC on empty page or zero went", async () => {
    const db = new InMemoryDatabase();
    db.executionIds.set("r1", "r1");
    db.rootTenants.set("r1", "t");
    db.treeFences.set("t\u0000r1", {});
    db.executionLeases.set("t\u0000r1", {
      lease: {
        tenantId: "t",
        rootExecutionId: "r1",
        holderInstanceId: "h",
        token: 1,
        expiresAt: new Date(0),
        remaining: ms(0),
      },
      released: true,
    });
    db.executionLeases.set("t\u0000r2", {
      lease: {
        tenantId: "t",
        rootExecutionId: "r2",
        holderInstanceId: "h",
        token: 1,
        expiresAt: new Date(0),
        remaining: ms(0),
      },
      released: true,
      isRetired: true,
    });
    type QueuedRow = (typeof db)["rootQueue"] extends Map<string, infer V> ? V : never;
    db.rootQueue.set(
      "t\u0000r1",
      asFixture<QueuedRow>({
        tenantId: "t",
        executionId: "r1",
        status: ExecutionRecordStatus.Queued,
      }),
    );

    const removed = await deleteInMemoryEndedTrees(db, {
      cutoff: NINE,
      limit: 10,
      isEnded: () => Promise.resolve(true),
      cursor: {},
    });
    expect(removed).toEqual([]);
    expect(db.executionLeases.has("t\u0000r1")).toBe(true);
    expect(db.executionLeases.has("t\u0000r2")).toBe(true);

    const fenceGone = await deleteInMemoryCollectableFences(db, {
      cutoff: NINE,
      now: () => NINE,
      limit: 10,
      holdsData: () => Promise.resolve([]),
      cursor: {},
    });
    expect(fenceGone).toEqual([]);
  });
});

describe("SQLite fence marks, unused id, ended-tree GC, and fence GC", () => {
  const openDb = () => {
    const connection = new SqliteConnection(
      asFixture<ResolvedSettings>({ kind: "sqlite", path: ":memory:" }),
    );
    return { database: connection.database, connection };
  };

  it("markFenceCollected returns -1 for missing id, settleFenceCollected writes 0, closedUnused skips changes===0", async () => {
    const { database, connection } = openDb();
    try {
      expect(markFenceCollected(database, { tenantId: "t", rootExecutionId: "missing" }, 500)).toBe(
        -1,
      );
      database
        .prepare(
          "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
        )
        .run("t", "r1", "r1");
      database
        .prepare(
          "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, lease_ended_at) VALUES (?, ?, ?)",
        )
        .run("t", "r1", 10);
      expect(markFenceCollected(database, { tenantId: "t", rootExecutionId: "r1" }, 500)).toBe(500);
      settleFenceCollected(database, { tenantId: "t", rootExecutionId: "r1" });
      const row = database
        .prepare(
          "SELECT fence_collected FROM execution_ids WHERE tenant_id = ? AND execution_id = ?",
        )
        .get("t", "r1") as { fence_collected: number };
      expect(row.fence_collected).toBe(0);

      // closing an already-ended or leased id does not overwrite lease_ended_at
      closedUnused(database, { tenantId: "t", executionId: "r1" }, 999);
      closedUnused(database, { tenantId: "t", executionId: "r1" }, 1234);
      const fence = database
        .prepare(
          "SELECT lease_ended_at FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ?",
        )
        .get("t", "r1") as { lease_ended_at: number };
      expect(fence.lease_ended_at).toBe(999);
    } finally {
      connection.onDestroy();
    }
  });

  it("deleteEndedTrees keeps queued roots and deleteCollectableFences settles marks on failure and empty page", async () => {
    const { database, connection } = openDb();
    try {
      database
        .prepare(
          "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
        )
        .run("t", "r1", "r1");
      database
        .prepare(
          "INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released) VALUES (?, ?, ?, ?, ?, 1)",
        )
        .run("t", "r1", "h", 1, 0);
      database
        .prepare(
          "INSERT INTO root_execution_queue (tenant_id, execution_id, thread_id, workflow, start_name, status, tenant_weight, queued_at) VALUES (?, ?, 'th', 'wf', 's', 'queued', 1, 0)",
        )
        .run("t", "r1");

      const gone = await deleteEndedTrees(connection, {
        cutoff: NINE,
        limit: 10,
        isEnded: () => Promise.resolve(true),
        cursor: {},
      });
      expect(gone).toEqual([]);

      const empty = await deleteCollectableFences(connection, {
        cutoff: NINE,
        now: () => NINE,
        limit: 10,
        holdsData: () => Promise.resolve([]),
        cursor: {},
      });
      expect(empty).toEqual([]);

      // settledPage calls settleFenceCollected
      database
        .prepare(
          "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, lease_ended_at) VALUES (?, ?, ?)",
        )
        .run("t", "r2", 0);
      database
        .prepare(
          "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
        )
        .run("t", "r2", "r2");
      const mark = markFenceCollected(database, { tenantId: "t", rootExecutionId: "r2" }, 100);
      const markedRow: MarkedRow = {
        row: {
          tenant_id: "t",
          root_execution_id: "r2",
          lease_ended_at: 0,
          owner_id: null,
          thread_id: null,
        },
        tree: { tenantId: "t", rootExecutionId: "r2", executionIds: [] },
        mark,
        reliesOnSibling: false,
      };
      const removed = settledPage(connection, [markedRow], { cutoff: 1000, answers: [false] });
      expect(removed).toEqual([{ tenantId: "t", rootExecutionId: "r2" }]);
      const settled = database
        .prepare(
          "SELECT fence_collected FROM execution_ids WHERE tenant_id = ? AND execution_id = ?",
        )
        .get("t", "r2") as { fence_collected: number };
      expect(settled.fence_collected).toBe(0);
    } finally {
      connection.onDestroy();
    }
  });
});

describe("local-disk-erase edge cases", () => {
  it("handles isRealDirectory, readRegularFile, markOwnerFile, removeOwnerIndex non-digest entries, localDiskErasing, and localDiskProbing", async () => {
    const folder = makeTempDir();
    expect(await isRealDirectory(join(folder, "missing"))).toBe(false);
    expect(await readRegularFile(join(folder, "missing"))).toBeUndefined();

    const dirTarget = join(folder, "dir-not-file");
    mkdirSync(dirTarget);
    await expect(readRegularFile(dirTarget)).rejects.toBeInstanceOf(StoreError.UnreadableRecord);

    const file = fileOf({ tenantId: "acme", ownerId: "run-1", fileId: "f-1" });
    const marker = await markOwnerFile(folder, file);
    expect(existsSync(marker)).toBe(true);
    // calling again hits EEXIST and succeeds
    expect(await markOwnerFile(folder, file)).toBe(marker);

    // non-digest marker is kept and prevents owner dir deletion
    const ownerDir = join(folder, hashOf("acme"), OWNERS_DIR, hashOf("run-1"));
    writeFileSync(join(ownerDir, "not-a-digest"), "");
    await removeOwnerIndex(folder, { tenantId: "acme", ownerId: "run-1" });
    expect(existsSync(join(ownerDir, "not-a-digest"))).toBe(true);
    expect(existsSync(marker)).toBe(false);

    // symlinked other owner dir is ignored during ownership check
    const targetOutside = makeTempDir();
    symlinkSync(targetOutside, join(folder, hashOf("acme"), OWNERS_DIR, hashOf("run-2")));
    const store = new LocalDiskFileRepository({ kind: "local-disk", directory: folder });
    await store.save(file);
    await removeStoredFile(folder, file);
    expect(await store.findMetadata(file)).toBeUndefined();

    // localDiskProbing and localDiskErasing filter by tenantId and roots
    const f1 = fileOf({ tenantId: "acme", ownerId: "r1", fileId: "a1" });
    const f2 = fileOf({ tenantId: "other", ownerId: "r1", fileId: "o1" });
    const probe = localDiskProbing(() => Promise.resolve([f1, f2]));
    expect(
      await probe([
        { tenantId: "acme", rootExecutionId: "r1", executionIds: [] },
        { tenantId: "acme", rootExecutionId: "r2", executionIds: ["r1"] },
        { tenantId: "acme", rootExecutionId: "r3", executionIds: [] },
      ]),
    ).toEqual([true, true, false]);

    const deleteByOwner = vi.fn(() => Promise.resolve());
    const erase = localDiskErasing({ folder, deleteByOwner }, () => Promise.resolve([f1, f2]));
    const res = await erase({
      scope: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u1" },
      keys: () => Promise.resolve({ roots: ["r1"], threads: [] }),
    });
    expect(res.erased).toEqual({ files: 1 });
    expect(deleteByOwner).toHaveBeenCalledWith({ tenantId: "acme", ownerId: "r1" });

    // tenant erasure removes whole folder
    mkdirSync(join(folder, hashOf("acme")), { recursive: true });
    writeFileSync(join(folder, hashOf("acme"), "x"), "1");
    await erase({
      scope: { kind: ErasureKind.Tenant, tenantId: "acme" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(existsSync(join(folder, hashOf("acme")))).toBe(false);
    expect(readdirSync(folder)).not.toContain(hashOf("acme"));
  });
});
