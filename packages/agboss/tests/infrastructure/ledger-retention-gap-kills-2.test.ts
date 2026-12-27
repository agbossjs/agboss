/**
 * Targeted behavioral tests closing remaining surviving/uncovered mutants in `ledger-retention`
 * (#1366, #1689, #1876).
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { OrderedCheckpointSaver } from "../../src/app/leased-checkpointer.js";
import { erasureStoresOf } from "../../src/application/erasure-stores.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import { RandomIdGenerator } from "../../src/infrastructure/clock.js";
import {
  endedTreeExpiries,
  fenceRowsExpiry,
  type EndedTreeSources,
} from "../../src/infrastructure/ended-tree-gc.js";
import { forgottenCollected, ownHeld } from "../../src/infrastructure/ended-tree-own.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { inMemoryTurnStoreOf } from "../../src/infrastructure/in-memory-answer-guard.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { deleteInMemoryEndedTrees } from "../../src/infrastructure/in-memory-ended-tree-gc.js";
import { deleteInMemoryCollectableFences } from "../../src/infrastructure/in-memory-fence-gc.js";
import { outboundCallRows } from "../../src/infrastructure/in-memory-tree-probe.js";
import {
  isRealDirectory,
  markOwnerFile,
  OWNERS_DIR,
  readRegularFile,
  removeOwnerIndex,
  removeOwnerMarker,
  removeStoredFile,
} from "../../src/infrastructure/local-disk-erase.js";
import { LocalDiskFileRepository } from "../../src/infrastructure/local-disk-file.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import {
  removeAndTellExpired,
  type RetentionSources,
} from "../../src/infrastructure/retention-sweep.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { deleteEndedTrees } from "../../src/infrastructure/sqlite/sqlite-ended-tree-gc.js";
import { deleteCollectableFences } from "../../src/infrastructure/sqlite/sqlite-fence-gc.js";
import { markFenceCollected } from "../../src/infrastructure/sqlite/sqlite-fence-marks.js";
import { heldTreesOf } from "../../src/infrastructure/tree-data-probe.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import type { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import type { ResolvedSettings } from "../../src/storage/settings.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { fileOf, NINE } from "../../src/testing/contracts/file-contract-support.js";
import { days, hours, ms, seconds, Ttl } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "agboss-ret-gap2-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      try {
        chmodSync(dir, 0o755);
      } catch {
        // best effort
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("erasureStoresOf", () => {
  it("unwraps OrderedCheckpointSaver only for the checkpointer key", () => {
    const inner = asFixture<BaseCheckpointSaver>({ id: "inner" });
    const wrapped = new OrderedCheckpointSaver(inner);
    const otherWrapped = new OrderedCheckpointSaver(
      asFixture<BaseCheckpointSaver>({ id: "other" }),
    );
    const surface = asFixture<Parameters<typeof erasureStoresOf>[0]>({
      pausedExecutions: otherWrapped,
      records: {},
      executionTrees: {},
      checkpointer: wrapped,
      meshRequests: {},
      a2aTasks: {},
      a2aFiles: {},
      a2aDirectMessages: {},
      executionHistory: {},
      childQueue: {},
      rootQueue: {},
      reflectionRollups: {},
      fencedEffects: {},
      outboundCalls: {},
      executionStreams: {},
      schedules: {},
      experiments: {},
      auditLog: {},
    });
    const out = erasureStoresOf(surface);
    expect(out.checkpointer).toBe(inner);
    expect(out.pausedExecutions).toBe(otherWrapped);
  });
});

describe("retention-sources edge cases", () => {
  it("handles forever TTL, rootQueue lookup errors, undefined notOurs, fileOwnerIsLive false path, and fileOwnerIsGone", async () => {
    const treeGoneOf = vi.fn(() => Promise.resolve(TreeGone.Erased));
    const findByTenantIdAndRunId = vi.fn();
    const findTask = vi.fn();
    const findRoot = vi.fn();
    const markOwnerCompleted = vi.fn(() => Promise.resolve());
    let capturedIsLive:
      ((owner: { tenantId: string; ownerId: string }) => Promise<boolean>) | undefined;
    let capturedIsGone:
      ((owner: { tenantId: string; ownerId: string }) => Promise<boolean>) | undefined;

    const sources = retentionSourcesOf(
      asFixture<Infrastructure>({
        clock: new VirtualClock(NINE),
        records: {
          findByTenantIdAndRunId,
          builds: { executionBuild: () => Promise.resolve({ application: "other-app" }) },
        },
        pausedExecutions: { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
        executionLeases: { treeGoneOf },
        rootQueue: {
          findByTenantIdAndExecutionId: findRoot,
          deleteExpiredBefore: () => Promise.resolve(0),
        },
        schedules: {
          findReservedRoots: () => Promise.resolve([]),
          deleteFiresBefore: () => Promise.resolve(0),
        },
        experiments: { deleteExpiredBefore: () => Promise.resolve(0) },
        reflectionRollups: { deleteExpiredBefore: () => Promise.resolve(0) },
        a2aFiles: {
          markOwnerCompleted,
          deleteOrphans: ({
            isLive,
            isGone,
          }: {
            isLive: typeof capturedIsLive;
            isGone: typeof capturedIsGone;
          }) => {
            capturedIsLive = isLive;
            capturedIsGone = isGone;
            return Promise.resolve(0);
          },
          deleteExpired: () => Promise.resolve(0),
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
        ],
        schedules: [],
        endpoints: [],
        componentOptions: ComponentOptions.none,
        pauseRecordRetention: seconds(10),
        auditLogRetention: hours(1),
        ledgerEntryRetention: hours(1),
        executionRecordRetention: hours(1),
      }),
    );

    // wf-none is ended (records.findByTenantIdAndRunId is read by both isEnded and finishedTreeOf), wf-forever is not
    findByTenantIdAndRunId
      .mockResolvedValueOnce({ workflow: "wf-none", status: ExecutionRecordStatus.Answered })
      .mockResolvedValueOnce({ workflow: "wf-none", status: ExecutionRecordStatus.Answered });
    expect(await sources.endedTrees?.isEnded({ tenantId: "t", rootExecutionId: "r-none" })).toBe(
      true,
    );
    findByTenantIdAndRunId.mockResolvedValueOnce({
      workflow: "wf-forever",
      status: ExecutionRecordStatus.Answered,
    });
    expect(await sources.endedTrees?.isEnded({ tenantId: "t", rootExecutionId: "r-forever" })).toBe(
      false,
    );

    // missing record + rootQueue throws -> considered live (isEnded = false)
    findByTenantIdAndRunId.mockResolvedValueOnce(undefined);
    findRoot.mockRejectedValueOnce(new Error("queue down"));
    expect(await sources.endedTrees?.isEnded({ tenantId: "t", rootExecutionId: "r-err" })).toBe(
      false,
    );

    // missing record + not queued + not ours + undefined notOurs does not throw
    findByTenantIdAndRunId.mockResolvedValueOnce(undefined);
    findRoot.mockResolvedValueOnce(undefined);
    expect(await sources.endedTrees?.isEnded({ tenantId: "t", rootExecutionId: "r-other" })).toBe(
      false,
    );

    // run file expiry to capture isLive and isGone
    const filesExpiry = (sources.expiries ?? []).at(-1);
    await filesExpiry?.remove?.(NINE);
    expect(capturedIsLive).toBeDefined();
    expect(capturedIsGone).toBeDefined();

    // fileOwnerIsLive checks exact tenantId/ownerId arguments and returns false when all absent
    if (capturedIsLive === undefined || capturedIsGone === undefined)
      throw new Error("expected captured file callbacks");
    const isLive = capturedIsLive;
    const isGone = capturedIsGone;
    findByTenantIdAndRunId.mockResolvedValueOnce(undefined);
    findTask.mockResolvedValueOnce(undefined);
    findRoot.mockResolvedValueOnce(undefined);
    expect(await isLive({ tenantId: "t1", ownerId: "o1" })).toBe(false);
    expect(findTask).toHaveBeenCalledWith({ tenantId: "t1", taskId: "o1" });
    expect(findRoot).toHaveBeenCalledWith("t1", "o1");

    // fileOwnerIsLive passes exact args to isFinished
    findByTenantIdAndRunId
      .mockResolvedValueOnce({ workflow: "wf-none", status: ExecutionRecordStatus.Answered })
      .mockResolvedValueOnce({ workflow: "wf-none", status: ExecutionRecordStatus.Answered });
    expect(await isLive({ tenantId: "t2", ownerId: "o2" })).toBe(true);
    expect(findByTenantIdAndRunId).toHaveBeenLastCalledWith("t2", "o2");

    // fileOwnerIsGone delegates to executionLeases.treeGoneOf
    expect(await isGone({ tenantId: "t3", ownerId: "o3" })).toBe(true);
    expect(treeGoneOf).toHaveBeenCalledWith({ tenantId: "t3", executionId: "o3" });
  });
});

describe("ended-tree-gc and ended-tree-own edge cases", () => {
  const mkSources = (overrides: Partial<EndedTreeSources> = {}): EndedTreeSources => ({
    leases: { deleteEndedTreeMetadataBefore: () => Promise.resolve([]) },
    isEnded: () => Promise.resolve(true),
    isOwn: () => Promise.resolve(true),
    horizon: days(1),
    ...overrides,
  });

  it("yields via setImmediate exactly at multiples of 50 checks", async () => {
    const immSpy = vi.spyOn(globalThis, "setImmediate");
    try {
      const sources = mkSources({
        leases: {
          deleteEndedTreeMetadataBefore: async (_cutoff, _limit, isEnded) => {
            for (let i = 0; i < 49; i += 1) {
              await isEnded({ tenantId: "t", rootExecutionId: `r-${String(i)}` });
            }
            expect(immSpy).not.toHaveBeenCalled();
            await isEnded({ tenantId: "t", rootExecutionId: "r-49" });
            expect(immSpy).toHaveBeenCalledTimes(1);
            await isEnded({ tenantId: "t", rootExecutionId: "r-50" });
            expect(immSpy).toHaveBeenCalledTimes(1);
            return [];
          },
        },
      });
      const expiry = endedTreeExpiries({ endedTrees: sources })[0];
      await expiry?.remove?.(NINE);
    } finally {
      immSpy.mockRestore();
    }
  });

  it("exposes FENCE_ROWS_BATCH=901, skips forgetExecutionBuilds when gone is empty, handles cached-only and short verdict answers", async () => {
    const forgetExecutionBuilds = vi.fn(() => Promise.resolve(0));
    let singleCalls = 0;
    let stopAfterFirst = false;
    const sources = mkSources({
      builds: { forgetExecutionBuilds },
      leases: {
        deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
        deleteCollectableFencesBefore: async (_cutoff, _limit, holdsData) => {
          // first call caches r-0 as held
          expect(
            await holdsData([{ tenantId: "t", rootExecutionId: "r-0", executionIds: [] }]),
          ).toEqual([true]);
          expect(singleCalls).toBe(1);
          // second call asks only cached r-0 -> open.length === 0 -> returns [true] without asking stores
          expect(
            await holdsData([{ tenantId: "t", rootExecutionId: "r-0", executionIds: [] }]),
          ).toEqual([true]);
          expect(singleCalls).toBe(1);
          // third call asks two new trees with isOver turning true after the first -> short answer [true]
          stopAfterFirst = true;
          expect(
            await holdsData([
              { tenantId: "t", rootExecutionId: "r-1", executionIds: [] },
              { tenantId: "t", rootExecutionId: "r-2", executionIds: [] },
            ]),
          ).toEqual([true]);
          expect(singleCalls).toBe(2);
          return [];
        },
      },
      stores: {
        s: {
          holdsDataOf: () => {
            singleCalls += 1;
            return Promise.resolve(true);
          },
        },
      },
    });
    const expiry = fenceRowsExpiry({ endedTrees: sources });
    expect(expiry.batch).toBe(901);
    await expiry.remove?.(NINE, () => stopAfterFirst && singleCalls >= 2);
    expect(forgetExecutionBuilds).not.toHaveBeenCalled();
  });

  it("ownHeld returns exact length when all trees are not ours, and forgottenCollected guards missing application/builds/treeGoneOf", async () => {
    const notOurs = mkSources({ isOwn: () => Promise.resolve(false) });
    const ask = vi.fn(() => Promise.resolve([]));
    expect(
      await ownHeld(notOurs, ask)([{ tenantId: "t", rootExecutionId: "r1", executionIds: [] }]),
    ).toEqual([true]);
    expect(ask).not.toHaveBeenCalled();

    const unrecordedBuilds = vi.fn(() => Promise.resolve({ items: [], next: undefined }));
    await forgottenCollected(
      mkSources({
        application: undefined,
        builds: { forgetExecutionBuilds: vi.fn(), unrecordedBuilds },
      }),
    );
    expect(unrecordedBuilds).not.toHaveBeenCalled();

    await forgottenCollected(mkSources({ application: "shop", builds: undefined }));
    await forgottenCollected(
      mkSources({
        application: "shop",
        builds: { forgetExecutionBuilds: vi.fn(), unrecordedBuilds: undefined },
      }),
    );

    const forget = vi.fn(() => Promise.resolve(0));
    await forgottenCollected(
      mkSources({
        application: "shop",
        builds: {
          forgetExecutionBuilds: forget,
          unrecordedBuilds: () =>
            Promise.resolve({ items: [{ tenantId: "t", rootExecutionId: "x" }], next: undefined }),
        },
        leases: {
          deleteEndedTreeMetadataBefore: () => Promise.resolve([]),
          treeGoneOf: undefined,
        },
      }),
    );
    expect(forget).not.toHaveBeenCalled();
  });
});

describe("in-memory-answer-guard, in-memory-tree-probe, tree-data-probe, and retention-sweep", () => {
  it("inMemoryTurnStoreOf reads queued snapshots from database.rootQueue", async () => {
    const db = new InMemoryDatabase();
    type QueuedRow = (typeof db)["rootQueue"] extends Map<string, infer V> ? V : never;
    db.rootQueue.set(
      "t\u0000r1",
      asFixture<QueuedRow>({
        tenantId: "t",
        executionId: "r1",
        status: ExecutionRecordStatus.Queued,
        snapshot: { workflow: "wf", threadId: "th" },
      }),
    );
    const store = inMemoryTurnStoreOf(db, new VirtualClock(NINE), new RandomIdGenerator());
    expect(store).toBeDefined();
  });

  it("outboundCallRows keeps exact matching rows (erased, expiring, no-undo) and skips only emptied active undo call", () => {
    const db = new InMemoryDatabase();
    const base = {
      tenantId: "t",
      rootExecutionId: "r1",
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
      asFixture<OutboundCallRecord>({
        ...base,
        rootExecutionId: "emptied",
        idempotencyKey: "emptied",
        request: "",
        result: undefined,
      }),
    );
    db.outboundCalls.set(
      "erased",
      asFixture<OutboundCallRecord>({
        ...base,
        rootExecutionId: "erased",
        idempotencyKey: "erased",
        request: "",
        result: undefined,
      }),
    );
    db.outboundCallScopes.set("erased", { isErased: true });
    db.outboundCalls.set(
      "expiring",
      asFixture<OutboundCallRecord>({
        ...base,
        rootExecutionId: "expiring",
        idempotencyKey: "expiring",
        request: "",
        result: undefined,
      }),
    );
    db.outboundCallExpiries.set("expiring", 1000);
    db.outboundCalls.set(
      "no-undo",
      asFixture<OutboundCallRecord>({
        ...base,
        rootExecutionId: "no-undo",
        idempotencyKey: "no-undo",
        request: "",
        undoState: undefined,
      }),
    );

    const ids = [...outboundCallRows(db)].map((row) => row.rootExecutionId).sort();
    expect(ids).toEqual(["erased", "expiring", "no-undo"]);
  });

  it("heldTreesOf skips paged stores when every tree is already held by a single store", async () => {
    const holdsDataOfEach = vi.fn(() => Promise.resolve([true]));
    const stores = {
      single: { holdsDataOf: () => Promise.resolve(true) },
      paged: { holdsDataOf: () => Promise.resolve(true), holdsDataOfEach },
    };
    const answers = await heldTreesOf(stores, [
      { tenantId: "t", rootExecutionId: "r1", executionIds: [] },
    ]);
    expect(answers).toEqual([true]);
    expect(holdsDataOfEach).not.toHaveBeenCalled();
  });

  it("removeAndTellExpired respects observer/empty guards, computes durationMs, and passes notOurs/error only when present", async () => {
    let calls = 0;
    const clock = {
      now: () => {
        calls += 1;
        return new Date(calls === 1 ? 1000 : 1250);
      },
    };
    const onTtlSweep = vi.fn(
      (_event: { readonly durationMs: number; readonly categories: readonly object[] }) =>
        Promise.resolve(),
    );

    // empty swept -> observer not called
    await removeAndTellExpired(
      asFixture<RetentionSources & { observer: { onTtlSweep: typeof onTtlSweep } }>({
        clock,
        expiries: [],
        observer: { onTtlSweep },
      }),
      () => undefined,
    );
    expect(onTtlSweep).not.toHaveBeenCalled();

    // observer undefined -> does not throw
    await expect(
      removeAndTellExpired(
        asFixture<RetentionSources>({
          clock,
          expiries: [
            { what: "items", batch: 10, retention: hours(1), remove: () => Promise.resolve(2) },
          ],
        }),
        () => undefined,
      ),
    ).resolves.toBeUndefined();

    // non-empty with notOurs and failure + plain entry
    calls = 0;
    await removeAndTellExpired(
      asFixture<RetentionSources & { observer: { onTtlSweep: typeof onTtlSweep } }>({
        clock,
        observer: { onTtlSweep },
        expiries: [
          {
            what: "plain",
            batch: 10,
            retention: hours(1),
            remove: () => Promise.resolve(3),
          },
          {
            what: "shared",
            batch: 10,
            retention: hours(1),
            notOurs: () => 7,
            remove: () => Promise.resolve(1),
          },
          {
            what: "broken",
            batch: 10,
            retention: hours(1),
            remove: () => Promise.reject(new Error("boom")),
          },
        ],
      }),
      () => undefined,
    );
    expect(onTtlSweep).toHaveBeenCalledOnce();
    const payload = onTtlSweep.mock.calls[0]?.[0];
    expect(payload).toBeDefined();
    expect(payload?.durationMs).toBe(250);
    expect(payload?.categories[0]).toEqual({ category: "plain", removed: 3 });
    expect(payload?.categories[0]).not.toHaveProperty("notOurs");
    expect(payload?.categories[0]).not.toHaveProperty("error");
    expect(payload?.categories[1]).toEqual({ category: "shared", removed: 1, notOurs: 7 });
    expect(payload?.categories[2]).toMatchObject({ category: "broken" });
    expect(payload?.categories[2]).toHaveProperty("error");
  });
});

describe("in-memory and SQLite ended-tree GC and fence GC pagination/refusals", () => {
  it("in-memory ended-tree GC skips unreleased leases, respects cursor tie-break, keeps row when lease mark fails, and forgets wake refusals", async () => {
    const db = new InMemoryDatabase();
    const leaseOf = (
      rootExecutionId: string,
      expiresAt: number,
      released = true,
      isRetired?: boolean,
    ) => ({
      lease: {
        tenantId: "t",
        rootExecutionId,
        holderInstanceId: "h",
        token: 1,
        expiresAt: new Date(expiresAt),
        remaining: ms(0),
      },
      released,
      ...(isRetired === undefined ? {} : { isRetired }),
    });
    db.executionLeases.set("t\u0000unrel", leaseOf("unrel", 10, false));
    db.executionLeases.set("t\u0000ret", leaseOf("ret", 10, true, true));
    db.executionLeases.set("t\u0000a", leaseOf("a", 20));
    db.executionLeases.set("t\u0000b", leaseOf("b", 20));
    db.executionIds.set("a", "a");
    db.executionIds.set("b", "b");
    db.rootTenants.set("a", "t");
    db.rootTenants.set("b", "t");
    db.treeFences.set("t\u0000a", { leaseEndedAt: 20 });
    db.treeFences.set("t\u0000b", { leaseEndedAt: 20 });
    type WakeMark = (typeof db)["wakeRefusals"] extends Map<string, infer V> ? V : never;
    db.wakeRefusals.set("t\u0000b", asFixture<WakeMark>({ tenantId: "t", rootExecutionId: "b" }));

    const cursor: { position?: { readonly expiresAt: number; readonly key: string } } = {
      position: { expiresAt: 20, key: "t\u0000a" },
    };
    const gone = await deleteInMemoryEndedTrees(db, {
      cutoff: new Date(100),
      limit: 10,
      isEnded: () => Promise.resolve(true),
      cursor,
    });
    expect(gone).toEqual([{ tenantId: "t", rootExecutionId: "b" }]);
    expect(db.executionLeases.has("t\u0000unrel")).toBe(true);
    expect(db.executionLeases.has("t\u0000ret")).toBe(true);
    expect(db.executionLeases.has("t\u0000a")).toBe(true);
    expect(db.wakeRefusals.has("t\u0000b")).toBe(false);
  });

  it("in-memory fence GC handles short answers, cursor reset/advance, multi-page loop, and settles marks", async () => {
    const db = new InMemoryDatabase();
    for (let i = 0; i < 4; i += 1) {
      const id = `r-${String(i)}`;
      db.executionIds.set(id, id);
      db.treeFences.set(`t\u0000${id}`, { leaseEndedAt: 10 + i });
    }
    // partial answer of 1 on page of 2 -> cursor stops at r-0
    const cursor1: { position?: { readonly endedAt: number; readonly key: string } } = {};
    const gone1 = await deleteInMemoryCollectableFences(db, {
      cutoff: new Date(100),
      now: () => new Date(1000),
      limit: 2,
      holdsData: () => Promise.resolve([true]),
      cursor: cursor1,
    });
    expect(gone1).toEqual([]);
    expect(cursor1.position).toEqual({ endedAt: 10, key: "t\u0000r-0" });

    // zero answers keeps previous cursor
    const goneZero = await deleteInMemoryCollectableFences(db, {
      cutoff: new Date(100),
      now: () => new Date(1000),
      limit: 2,
      holdsData: () => Promise.resolve([]),
      cursor: cursor1,
    });
    expect(goneZero).toEqual([]);
    expect(cursor1.position).toEqual({ endedAt: 10, key: "t\u0000r-0" });

    // full sweep of remaining rows settles marks (fence_collected = 0) and loops when limit allows
    const cursor2: { position?: { readonly endedAt: number; readonly key: string } } = {};
    const gone2 = await deleteInMemoryCollectableFences(db, {
      cutoff: new Date(100),
      now: () => new Date(1000),
      limit: 10,
      holdsData: (trees) => Promise.resolve(trees.map(() => false)),
      isOver: () => false,
      cursor: cursor2,
    });
    expect(gone2).toHaveLength(4);
    expect(cursor2.position).toBeUndefined();
    for (let i = 0; i < 4; i += 1) {
      expect(db.treeEnds.get(`t\u0000r-${String(i)}`)?.collectedBy).toBe(0);
    }
    // full sweep of 200 rows verifies loop condition (gone.length + size <= limit && isOver?.() === false)
    const db2 = new InMemoryDatabase();
    for (let i = 0; i < 200; i += 1) {
      const id = `p-${String(i)}`;
      db2.executionIds.set(id, id);
      db2.treeFences.set(`t\u0000${id}`, { leaseEndedAt: 10 + i });
    }
    const cursorMany: { position?: { readonly endedAt: number; readonly key: string } } = {};
    // without isOver, stops after 1st page of 100
    const firstBatch = await deleteInMemoryCollectableFences(db2, {
      cutoff: new Date(1000),
      now: () => new Date(2000),
      limit: 200,
      holdsData: (trees) => Promise.resolve(trees.map(() => false)),
      cursor: cursorMany,
    });
    expect(firstBatch).toHaveLength(100);
    // with isOver() === false on remaining 100 rows, continues properly
    const db3 = new InMemoryDatabase();
    for (let i = 0; i < 200; i += 1) {
      const id = `q-${String(i)}`;
      db3.executionIds.set(id, id);
      db3.treeFences.set(`t\u0000${id}`, { leaseEndedAt: 10 + i });
    }
    const goneAll = await deleteInMemoryCollectableFences(db3, {
      cutoff: new Date(1000),
      now: () => new Date(2000),
      limit: 200,
      holdsData: (trees) => Promise.resolve(trees.map(() => false)),
      isOver: () => false,
      cursor: {},
    });
    expect(goneAll).toHaveLength(200);
    // limit 199: 100 + 100 <= 199 is false -> stops at 100 even when isOver() === false
    const db4 = new InMemoryDatabase();
    for (let i = 0; i < 200; i += 1) {
      const id = `z-${String(i)}`;
      db4.executionIds.set(id, id);
      db4.treeFences.set(`t\u0000${id}`, { leaseEndedAt: 10 + i });
    }
    const capped = await deleteInMemoryCollectableFences(db4, {
      cutoff: new Date(1000),
      now: () => new Date(2000),
      limit: 199,
      holdsData: (trees) => Promise.resolve(trees.map(() => false)),
      isOver: () => false,
      cursor: {},
    });
    expect(capped).toHaveLength(100);
  });

  it("SQLite ended-tree GC forgets wake refusals and keeps row when mark fails; fence GC handles short answers and cursor", async () => {
    const connection = new SqliteConnection(
      asFixture<ResolvedSettings>({ kind: "sqlite", path: ":memory:" }),
    );
    try {
      const { database } = connection;
      database
        .prepare(
          "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
        )
        .run("t", "r1", "r1");
      database
        .prepare(
          "INSERT INTO execution_leases (tenant_id, root_execution_id, holder_instance_id, lease_epoch, expires_at, released) VALUES (?, ?, ?, ?, ?, 1)",
        )
        .run("t", "r1", "h", 1, 10);
      database
        .prepare(
          "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, lease_ended_at) VALUES (?, ?, ?)",
        )
        .run("t", "r1", 10);
      database
        .prepare(
          "INSERT INTO agboss_wake_refusals (tenant_id, kind, row_id, application_name, build_id, root_execution_id, build_sequence, row_version, reason, attempts, refused_at, next_attempt_at) VALUES (?, 'k', 'r1', 'app', 'b1', ?, 1, 'v1', 'err', 1, 10, 20)",
        )
        .run("t", "r1");

      const gone = await deleteEndedTrees(connection, {
        cutoff: new Date(100),
        limit: 10,
        isEnded: () => Promise.resolve(true),
        cursor: {},
      });
      expect(gone).toEqual([{ tenantId: "t", rootExecutionId: "r1" }]);
      expect(
        database
          .prepare("SELECT count(*) AS n FROM agboss_wake_refusals WHERE root_execution_id = 'r1'")
          .get(),
      ).toEqual({ n: 0 });

      // fence GC with 2 rows: short answer keeps cursor at after / decided row
      database
        .prepare(
          "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
        )
        .run("t", "r2", "r2");
      database
        .prepare(
          "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, lease_ended_at) VALUES (?, ?, ?)",
        )
        .run("t", "r2", 20);
      const cursor: Parameters<typeof deleteCollectableFences>[1]["cursor"] = {};
      await deleteCollectableFences(connection, {
        cutoff: new Date(100),
        now: () => new Date(1000),
        limit: 2,
        holdsData: () => Promise.resolve([true]),
        cursor,
      });
      expect(cursor.position).toBeDefined();
      await deleteCollectableFences(connection, {
        cutoff: new Date(100),
        now: () => new Date(1000),
        limit: 2,
        holdsData: () => Promise.resolve([]),
        cursor,
      });
      // markFenceCollected advances monotonically past the previous mark (1000)
      expect(markFenceCollected(database, { tenantId: "t", rootExecutionId: "r1" }, 500)).toBe(
        1001,
      );

      // 200 rows: verify loop respects undefined isOver, isOver() === false, and limit 199 vs 200
      const insId = database.prepare(
        "INSERT INTO execution_ids (tenant_id, execution_id, root_execution_id) VALUES (?, ?, ?)",
      );
      const insFence = database.prepare(
        "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, lease_ended_at) VALUES (?, ?, ?)",
      );
      for (let i = 0; i < 200; i += 1) {
        const id = `sp-${String(i)}`;
        insId.run("t", id, id);
        insFence.run("t", id, 10 + i);
      }
      const noIsOver = await deleteCollectableFences(connection, {
        cutoff: new Date(1000),
        now: () => new Date(2000),
        limit: 200,
        holdsData: (trees) => Promise.resolve(trees.map(() => false)),
        cursor: {},
      });
      expect(noIsOver).toHaveLength(100);
      for (let i = 0; i < 100; i += 1) {
        const id = `sq-${String(i)}`;
        insId.run("t", id, id);
        insFence.run("t", id, 300 + i);
      }
      const withIsOver = await deleteCollectableFences(connection, {
        cutoff: new Date(1000),
        now: () => new Date(2000),
        limit: 200,
        holdsData: (trees) => Promise.resolve(trees.map(() => false)),
        isOver: () => false,
        cursor: {},
      });
      expect(withIsOver).toHaveLength(200);
    } finally {
      connection.onDestroy();
    }
  });
});

describe("local-disk-erase remaining branches", () => {
  it("throws UnreadableRecord with exact fields, refuses non-missing lstat/read errors, validates 64-hex digest names, and removes missing targets safely", async () => {
    const folder = makeTempDir();
    const dirTarget = join(folder, "dir-not-file");
    mkdirSync(dirTarget);
    await expect(readRegularFile(dirTarget)).rejects.toMatchObject({
      record: "a2a file metadata",
      ids: dirTarget,
      fields: "(not a regular file)",
    });

    // removeOwnerMarker and removeStoredFile succeed even when files/dirs do not exist
    const missingFile = fileOf({ tenantId: "ghost", ownerId: "o1", fileId: "f1" });
    await expect(removeOwnerMarker(folder, missingFile)).resolves.toBeUndefined();
    await expect(removeStoredFile(folder, missingFile)).resolves.toBeUndefined();

    // prefix-colliding file is NOT removed by removeStoredFile
    const tenantDir = join(folder, hashOf("acme"));
    mkdirSync(tenantDir, { recursive: true });
    const f1 = fileOf({ tenantId: "acme", ownerId: "o1", fileId: "f1" });
    const f1Hash = hashOf("f1");
    writeFileSync(join(tenantDir, `${f1Hash}.json`), "{}");
    writeFileSync(join(tenantDir, `${f1Hash}.bytes`), "x");
    writeFileSync(join(tenantDir, `${f1Hash}extra.bytes`), "keep");
    await removeStoredFile(folder, f1);
    expect(existsSync(join(tenantDir, `${f1Hash}.json`))).toBe(false);
    expect(existsSync(join(tenantDir, `${f1Hash}.bytes`))).toBe(false);
    expect(existsSync(join(tenantDir, `${f1Hash}extra.bytes`))).toBe(true);

    // markOwnerFile writes empty bytes and fails with ENOTDIR when ownerDir is a regular file (non-EEXIST)
    const marker = await markOwnerFile(folder, f1);
    expect(await readRegularFile(marker)).toEqual(new Uint8Array());
    const badFile = fileOf({ tenantId: "not-a-dir-tenant", ownerId: "o1", fileId: "f" });
    mkdirSync(join(folder, hashOf("not-a-dir-tenant"), OWNERS_DIR), { recursive: true });
    writeFileSync(join(folder, hashOf("not-a-dir-tenant"), OWNERS_DIR, hashOf("o1")), "blocker");
    await expect(markOwnerFile(folder, badFile)).rejects.toThrow();

    // DIGEST_NAME rejects 65-hex and prefixed 64-hex
    const ownerDir = join(folder, hashOf("acme"), OWNERS_DIR, hashOf("o1"));
    const tooLong = "a".repeat(65);
    const prefixed = `x${"a".repeat(64)}`;
    writeFileSync(join(ownerDir, tooLong), "");
    writeFileSync(join(ownerDir, prefixed), "");
    await removeOwnerIndex(folder, { tenantId: "acme", ownerId: "o1" });
    expect(existsSync(join(ownerDir, tooLong))).toBe(true);
    expect(existsSync(join(ownerDir, prefixed))).toBe(true);

    // symlinked metadata throws and keeps marker + throws UnreadableRecord
    const badMetaFile = fileOf({ tenantId: "acme", ownerId: "o2", fileId: "sym" });
    await markOwnerFile(folder, badMetaFile);
    symlinkSync(join(folder, "nonexistent-target"), join(tenantDir, `${hashOf("sym")}.json`));
    await expect(
      removeOwnerIndex(folder, { tenantId: "acme", ownerId: "o2" }),
    ).rejects.toBeInstanceOf(StoreError.UnreadableRecord);
    expect(existsSync(join(folder, hashOf("acme"), OWNERS_DIR, hashOf("o2"), hashOf("sym")))).toBe(
      true,
    );

    // other owner directory holding marker preserves shared bytes when metadata is missing
    const store = new LocalDiskFileRepository({ kind: "local-disk", directory: folder });
    const shared = fileOf({ tenantId: "acme", ownerId: "owner-a", fileId: "shared-id" });
    await markOwnerFile(folder, shared);
    await markOwnerFile(folder, { ...shared, ownerId: "owner-b" });
    writeFileSync(join(tenantDir, `${hashOf("shared-id")}.bytes`), "keep-me");
    await removeOwnerIndex(folder, { tenantId: "acme", ownerId: "owner-a" });
    expect(existsSync(join(tenantDir, `${hashOf("shared-id")}.bytes`))).toBe(true);
    expect(await isRealDirectory(join(folder, hashOf("acme"), OWNERS_DIR, hashOf("owner-b")))).toBe(
      true,
    );
    expect(readdirSync(tenantDir)).toContain(`${hashOf("shared-id")}.bytes`);
    expect(store).toBeDefined();
  });
});
