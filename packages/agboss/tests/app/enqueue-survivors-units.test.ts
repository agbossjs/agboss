/**
 * Unit tests for surviving and uncovered mutants in the `root-queue-enqueue` shard:
 * `enqueue-ended`, `enqueue-id`, `enqueue-recorded`, `enqueue-row`, `enqueue`,
 * `prepared-root`, `queued-root-end` (`parkedEnd` / `failedStart`), and `queued-turn`.
 */
import * as runtimeContextsMod from "../../src/flow/context/runtime-contexts.js";
import * as versionsMod from "../../src/run/versions.js";
import * as buildMod from "../../src/flow/runtime/build.js";
import * as runBudgetsMod from "../../src/run/run-budgets.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { endedRefusal } from "../../src/app/enqueue-ended.js";
import { claimedRootId } from "../../src/app/enqueue-id.js";
import {
  isKeyed,
  keptSnapshot,
  recordedRoot,
  replayedWrites,
  savedRow,
  threadAfterRow,
} from "../../src/app/enqueue-recorded.js";
import { closedUnused, openedRoot, type OpenedRoot } from "../../src/app/enqueue-row.js";
import { enqueuedAs } from "../../src/app/enqueue.js";
import type { EnqueueParts } from "../../src/app/enqueue-parts.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import { manualSlotKeyOf } from "../../src/app/manual-slot-key.js";
import { endOfUntaken, preparedRoot } from "../../src/app/prepared-root.js";
import { TREE_OVER } from "../../src/app/queued-unreadable.js";
import { failedStart, parkedEnd } from "../../src/app/queued-root-end.js";
import type { QueuedRootParts } from "../../src/app/run-queued-root.js";
import { withReservedExecutionId } from "../../src/app/tree-control.js";
import { WorkflowStartTextDto } from "../../src/dto/standard/framework.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { CostSource, ZERO_USAGE } from "../../src/finops/usage.js";
import type { ExecutionGraph } from "../../src/flow/runtime/build.js";
import type { PassBudgets } from "../../src/run/run-budgets.js";
import type { EnqueueOptions } from "../../src/app/enqueue-types.js";
import type { ExecutionContextValues } from "../../src/flow/context/context-values.js";
import { ExecutionOperation } from "../../src/core/observability.js";
import { usd } from "../../src/units/index.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { keptAsSpent } from "../../src/run/queued-turn.js";
import { RecordEnd, type NewTurn, type Turn } from "../../src/turns/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-12-01T12:00:00.000Z");

beforeEach(() => {
  vi.spyOn(versionsMod, "executionVersions").mockReturnValue({
    promptVersion: "p",
    modelVersion: "m",
    configVersion: "1.0.0",
    configHash: "h",
  });
  vi.spyOn(runBudgetsMod, "openExecutionBudgets").mockResolvedValue(
    asFixture<PassBudgets>({ meter: { record: vi.fn(), check: vi.fn() }, records: [] }),
  );
  vi.spyOn(runtimeContextsMod, "contextValuesOf").mockReturnValue(
    asFixture<ExecutionContextValues>({ tenant: { tenantId: "t-1", weight: 1 }, execution: {} }),
  );
});

const baseRow = (over: Partial<QueuedRootExecution> = {}): QueuedRootExecution => ({
  tenantId: "t-1",
  executionId: "exec-1",
  threadId: "th-1",
  ownerId: "owner-1",
  workflow: "wf-a",
  start: "startA",
  status: ExecutionRecordStatus.Queued,
  payload: JSON.stringify({
    input: { x: 1 },
    contexts: { tenant: { tenantId: "t-1", weight: 1 } },
  }),
  tenantWeight: 1,
  queuedAt: NOW,
  ...over,
});

const baseOpened = (over: Partial<OpenedRoot> = {}): OpenedRoot => {
  const row = baseRow(over.row);
  return {
    tenantId: row.tenantId,
    executionId: row.executionId,
    threadId: row.threadId,
    ownerId: row.ownerId,
    start: row.start,
    input: { x: 1 },
    isReserved: false,
    ...over,
    row,
  };
};

const baseTurn = (over: Partial<Turn> = {}): Turn =>
  asFixture<Turn>({
    id: "turn-1",
    tenantId: "t-1",
    threadId: "th-1",
    workflow: "wf-a",
    runId: "exec-1",
    status: ExecutionRecordStatus.Queued,
    costUsd: usd(0),
    createdAt: NOW.toISOString(),
    ...over,
  });

const newTurn: NewTurn = asFixture<NewTurn>({
  tenantId: "t-1",
  threadId: "th-1",
  workflow: "wf-a",
  runId: "exec-1",
  status: ExecutionRecordStatus.Queued,
});

const makeLog = () => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
});

const makeParts = (
  over: {
    log?: ReturnType<typeof makeLog>;
    turns?: Record<string, unknown>;
    rootQueue?: Record<string, unknown>;
    buildStamp?: { stamp: ReturnType<typeof vi.fn> };
    ownBuild?: {
      ref: { buildId: string; snapshotHash: string; buildSequence: number };
      keepSnapshot: ReturnType<typeof vi.fn>;
    };
    experiments?: EnqueueParts["experiments"];
    newRunId?: ReturnType<typeof vi.fn>;
    closeUnused?: ReturnType<typeof vi.fn>;
    deleteByOwner?: ReturnType<typeof vi.fn>;
    seal?: { encode?: ReturnType<typeof vi.fn>; open?: ReturnType<typeof vi.fn> };
    codec?: Record<string, unknown>;
    leases?: Record<string, unknown>;
    trees?: Record<string, unknown>;
    startSchema?: z.ZodType;
    admit?: EnqueueParts["admit"];
  } = {},
) => {
  class StartA {
    readonly tag = "startA";
  }
  const log = over.log ?? makeLog();
  const deleteByOwner = over.deleteByOwner ?? vi.fn(() => Promise.resolve());
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
    appendIfRunAbsent: vi.fn(() => Promise.resolve({ turn: baseTurn(), isNew: true })),
    createThread: vi.fn(() => Promise.resolve()),
    threadOwner: vi.fn(() => Promise.resolve({ owner: "owner-1" })),
    completeIfStatus: vi.fn(() => Promise.resolve(true)),
    completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.Written)),
    ...over.turns,
  };
  const rootQueue = {
    enqueue: vi.fn((row: QueuedRootExecution) =>
      Promise.resolve({ kind: "enqueued" as const, row }),
    ),
    findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
    notifyWorkAvailable: vi.fn(() => Promise.resolve()),
    releaseKey: vi.fn(() => Promise.resolve()),
    parkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)),
    unparkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)),
    requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
    ...over.rootQueue,
  };
  const leases = {
    markedOf: vi.fn(() =>
      Promise.resolve({ isCancelRequested: false, stop: undefined, pause: undefined }),
    ),
    pauseOf: vi.fn(() => Promise.resolve({ pause: undefined, hold: undefined })),
    requestCancel: vi.fn(() => Promise.resolve()),
    ...over.leases,
  };
  const trees = {
    get: vi.fn(() => Promise.resolve(undefined)),
    set: vi.fn(() => Promise.resolve()),
    saveIfAbsentInTree: vi.fn(() => Promise.resolve(true)),
    findByIdInTree: vi.fn(() => Promise.resolve(undefined)),
    deleteAllInTree: vi.fn(() => Promise.resolve()),
    ...over.trees,
  };
  const deps = asFixture<AppDeps>({
    config: { name: "wf-a", version: "1.0.0", defaults: {}, agents: {} },
    prompts: {},
    routers: [],
    memories: new Map(),
    guardrails: [],
    replyInterpreters: new Map(),
    rerankers: new Map(),
    featureSets: [],
    log,
    turns,
    takeoverLimit: undefined,
    buildStamp: over.buildStamp,
    container: {
      get: (token: unknown) => {
        if (token === FileRepository) return { deleteByOwner };
        throw new Error(`unexpected token ${String(token)}`);
      },
    },
    budgetLedger: new InMemoryCostLedgerRepository(),
    steering: {
      seal: over.seal ?? undefined,
      codec: over.codec ?? undefined,
      clock: { now: () => NOW },
    },
    graph: {
      workflow: "wf-a",
      nodes: new Map([
        [
          "StartA",
          {
            id: "StartA",
            kind: ComponentKind.WorkflowStart,
            component: StartA,
            declaration: {
              kind: ComponentKind.WorkflowStart,
              options: { name: "StartA", input: WorkflowStartTextDto },
            },
          },
        ],
        [
          "startA",
          {
            id: "startA",
            kind: ComponentKind.WorkflowStart,
            component: StartA,
            declaration: {
              kind: ComponentKind.WorkflowStart,
              options: { name: "startA", input: WorkflowStartTextDto },
            },
          },
        ],
      ]),
      edges: [],
    },
    registry: {
      tools: new Map(),
      agents: new Map(),
      models: new Map(),
      routers: new Map(),
      evaluators: new Map(),
    },
    executionBudgets: [],
    budgets: [],
    observer: {
      onExecutionStart: vi.fn(() => Promise.resolve()),
      onExecutionEnd: vi.fn(() => Promise.resolve()),
      onExecutionRejected: vi.fn(() => Promise.resolve()),
    },
  });
  const graph = asFixture<EnqueueParts["graph"]>(deps.graph);
  const contexts = asFixture<EnqueueParts["contexts"]>({
    tenant: { default: { tenantId: "t-1", weight: 1 }, spec: undefined },
    execution: undefined,
    list: [],
    byName: new Map(),
    specs: new Map(),
    all: [],
    has: () => false,
    get: () => undefined,
  });
  const inline = asFixture<EnqueueParts["inline"]>({
    check: vi.fn(),
    offload: vi.fn(() => Promise.resolve()),
    offloadNew: vi.fn(() => Promise.resolve()),
  });
  const parts = asFixture<EnqueueParts>({
    deps,
    graph,
    contexts,
    rootQueue,
    idGenerator: {
      newThreadId: vi.fn(() => "th-minted"),
      newRunId: vi.fn(() => "exec-minted"),
    },
    clock: { now: () => NOW },
    inline,
    ownBuild: over.ownBuild,
    experiments: over.experiments,
    cancel: { leases, trees },
    admit: over.admit ?? ((_req, fn) => fn()),
    accepting: vi.fn(),
    newRunId: over.newRunId ?? vi.fn(() => Promise.resolve("exec-1")),
    treeGoneOf: vi.fn(() => Promise.resolve(undefined)),
    closeUnused: over.closeUnused ?? vi.fn(() => Promise.resolve()),
  });
  return { parts, deps, log, turns, rootQueue, leases, trees, deleteByOwner, StartA };
};

const makeLease = (over: Partial<HeldExecutionLease> = {}): HeldExecutionLease =>
  asFixture<HeldExecutionLease>({
    tenantId: "t-1",
    rootExecutionId: "exec-1",
    leaseExecutionId: "exec-1",
    token: 5,
    holderInstanceId: "inst-1",
    taken: undefined,
    enterStep: vi.fn(() => Promise.resolve(vi.fn())),
    release: vi.fn(() => Promise.resolve()),
    ...over,
  });

const outcomeUnknown = (details?: { wasAccepted?: boolean }) =>
  new StoreError.OutcomeUnknown({
    message: "lost answer",
    store: "RootQueue",
    operation: "enqueue",
    source: StoreOutcomeSource.Framework,
    ...(details === undefined ? {} : { details }),
  });

describe("enqueue-ended", () => {
  it("omits cause when none is given and includes it when given", () => {
    const root = { tenantId: "t-1", executionId: "e-1", threadId: "th-1" };
    const withoutCause = endedRefusal(root);
    expect(Object.hasOwn(withoutCause, "cause")).toBe(false);

    const inner = new Error("erased");
    const withCause = endedRefusal(root, inner);
    expect(withCause.cause).toBe(inner);
  });
});

describe("enqueue-id", () => {
  it("sets isReserved when a fresh reserved id is claimed", async () => {
    const { parts } = makeParts({ newRunId: vi.fn(() => Promise.resolve("res-1")) });
    const result = await claimedRootId(parts, withReservedExecutionId({}, "res-1"), "t-1", "th-1");
    expect(result).toEqual({ executionId: "res-1", isReserved: true });
  });

  it("rethrows DuplicateExecutionId when no id was reserved", async () => {
    const dup = new ExecutionError.DuplicateExecutionId({ generator: "gen" });
    const { parts, turns } = makeParts({ newRunId: vi.fn(() => Promise.reject(dup)) });
    await expect(claimedRootId(parts, {}, "t-1", "th-1")).rejects.toBe(dup);
    expect(turns.findByTenantIdAndRunId).not.toHaveBeenCalled();
  });

  it("rethrows non-duplicate errors even when an id is reserved", async () => {
    const boom = new Error("boom");
    const { parts, turns } = makeParts({ newRunId: vi.fn(() => Promise.reject(boom)) });
    await expect(
      claimedRootId(parts, withReservedExecutionId({}, "res-1"), "t-1", "th-1"),
    ).rejects.toBe(boom);
    expect(turns.findByTenantIdAndRunId).not.toHaveBeenCalled();
  });

  it("rethrows DuplicateExecutionId for a reserved id whose record already exists", async () => {
    const dup = new ExecutionError.DuplicateExecutionId({ generator: "gen" });
    const { parts } = makeParts({
      newRunId: vi.fn(() => Promise.reject(dup)),
      turns: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve(baseTurn({ runId: "res-1" }))) },
    });
    await expect(
      claimedRootId(parts, withReservedExecutionId({}, "res-1"), "t-1", "th-1"),
    ).rejects.toBe(dup);
  });
});

describe("enqueue-recorded", () => {
  it("distinguishes schedule slot keys from own manual slot keys in isKeyed", () => {
    expect(isKeyed(baseOpened({ row: baseRow({ scheduleSlotKey: "app:sched:slot-1" }) }))).toBe(
      true,
    );
    expect(
      isKeyed(
        baseOpened({
          row: baseRow({
            executionId: "exec-1",
            scheduleSlotKey: manualSlotKeyOf("app", "sched", "exec-1"),
          }),
        }),
      ),
    ).toBe(false);
  });

  it("logs full context when two saves are unknown and returns erased when the landed row is erased", async () => {
    const lost = outcomeUnknown();
    const findByTenantIdAndExecutionId = vi.fn<() => Promise<QueuedRootExecution | undefined>>(() =>
      Promise.resolve(undefined),
    );
    const { parts, log } = makeParts({
      rootQueue: {
        enqueue: vi.fn(() => Promise.reject(lost)),
        findByTenantIdAndExecutionId,
      },
    });
    const root = baseOpened();
    await expect(savedRow(parts, root)).rejects.toBe(lost);
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.enqueue-unknown",
      `whether root ${root.executionId} was queued is unknown; its enqueue is refused: ${String(lost)}`,
      { executionId: root.executionId, tenantId: root.tenantId },
    );

    findByTenantIdAndExecutionId.mockResolvedValueOnce(baseRow({ erased: true }));
    await expect(savedRow(parts, root)).resolves.toEqual({ kind: "erased" });
  });

  it("skips keepSnapshot for a different snapshotHash and logs full warning when it rejects", async () => {
    const err = new Error("snap down");
    const keepSnapshot = vi.fn(() => Promise.reject(err));
    const { parts, log } = makeParts({
      ownBuild: {
        ref: { buildId: "b-1", snapshotHash: "hash-1", buildSequence: 1 },
        keepSnapshot,
      },
    });
    await keptSnapshot(parts, baseRow({ snapshotHash: "hash-other" }));
    expect(keepSnapshot).not.toHaveBeenCalled();

    const row = baseRow({ snapshotHash: "hash-1" });
    await keptSnapshot(parts, row);
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.snapshot-unsaved",
      `root ${row.executionId} is queued; whether the snapshot of its build is stored is unknown, and without it another build cannot start the root: ${String(err)}`,
      { executionId: row.executionId, tenantId: row.tenantId },
    );
  });

  it("logs deferred warnings for record, build stamp, and wake-up, and skips stamp when pinned", async () => {
    const recErr = new Error("rec fail");
    const stampErr = new Error("stamp fail");
    const wakeErr = new Error("wake fail");
    const stamp = vi.fn(() => Promise.reject(stampErr));
    const { parts, log } = makeParts({
      turns: { appendIfRunAbsent: vi.fn(() => Promise.reject(recErr)) },
      buildStamp: { stamp },
      rootQueue: { notifyWorkAvailable: vi.fn(() => Promise.reject(wakeErr)) },
    });
    const root = baseOpened();
    await recordedRoot(parts, root, newTurn);

    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.bookkeeping-deferred",
      `root ${root.executionId} is queued; its record is left to the worker that claims it: ${String(recErr)}`,
      { executionId: root.executionId, tenantId: root.tenantId },
    );
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.bookkeeping-deferred",
      `root ${root.executionId} is queued; its build stamp is left to the worker that claims it: ${String(stampErr)}`,
      { executionId: root.executionId, tenantId: root.tenantId },
    );
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.bookkeeping-deferred",
      `root ${root.executionId} is queued; its wake-up is left to the worker that claims it: ${String(wakeErr)}`,
      { executionId: root.executionId, tenantId: root.tenantId },
    );

    stamp.mockClear();
    await recordedRoot(parts, baseOpened({ row: baseRow({ targetBuildId: "b-2" }) }), newTurn);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("handles OutcomeUnknown without details in threadAfterRow", async () => {
    const err = outcomeUnknown();
    const { parts, log } = makeParts({
      turns: { createThread: vi.fn(() => Promise.reject(err)) },
    });
    const root = baseOpened();
    await expect(threadAfterRow(parts, root)).rejects.toBe(err);
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.enqueue-refused-queued",
      expect.stringContaining(root.executionId),
      { executionId: root.executionId, tenantId: root.tenantId },
    );
  });

  it("logs deferred record warning when replayedWrites fails to append the turn", async () => {
    const recErr = new Error("append fail");
    const { parts, log } = makeParts({
      turns: {
        threadOwner: vi.fn(() => Promise.resolve({ owner: "owner-1" })),
        appendIfRunAbsent: vi.fn(() => Promise.reject(recErr)),
      },
    });
    const row = baseRow();
    // direct check for replayedWrites logging deferred record warning
    await replayedWrites(parts, row);
    expect(log.warn).toHaveBeenCalledWith(
      "root-queue.bookkeeping-deferred",
      `root ${row.executionId} is queued; its record is left to the worker that claims it: ${String(recErr)}`,
      { executionId: row.executionId, tenantId: row.tenantId },
    );
  });
});

describe("enqueue-row", () => {
  it("calls closeUnused with tenantId and executionId on failure after id claim", async () => {
    const closeUnused = vi.fn(() => Promise.resolve());
    const { parts, StartA } = makeParts({
      closeUnused,
      newRunId: vi.fn(() => Promise.resolve("exec-99")),
      turns: { threadOwner: vi.fn(() => Promise.resolve(undefined)) },
      admit: async (req, fn) => {
        if (req.tenantId === "t-1") throw new Error("budget exhausted");
        return fn();
      },
    });
    await expect(
      openedRoot(
        parts,
        {},
        {
          name: "startA",
          input: { x: 1 },
          contexts: asFixture<ExecutionContextValues>({ tenant: { tenantId: "t-1", weight: 1 } }),
          access: { tenantId: "t-1", ownerId: "owner-1" },
        },
        { operation: ExecutionOperation.Enqueue, threadId: undefined, tenantId: "t-1" },
      ),
    ).rejects.toThrow("budget exhausted");
    expect(closeUnused).toHaveBeenCalledWith({}, { tenantId: "t-1", executionId: "exec-99" });

    // direct call ensures closedUnused itself invokes parts.closeUnused
    await closedUnused(parts, {}, { tenantId: "t-1", executionId: "exec-direct" });
    expect(closeUnused).toHaveBeenCalledWith({}, { tenantId: "t-1", executionId: "exec-direct" });
    expect(StartA).toBeDefined();
  });

  it("keeps blobs when payload encoding fails for a reserved id, and works without experiments", async () => {
    const deleteByOwner = vi.fn(() => Promise.resolve());
    const sealErr = new Error("payload too large");
    const { parts } = makeParts({
      deleteByOwner,
      experiments: undefined,
      turns: { threadOwner: vi.fn(() => Promise.resolve(undefined)) },
      codec: {
        assertFits: vi.fn(() => {
          throw sealErr;
        }),
      },
    });
    await expect(
      openedRoot(
        parts,
        withReservedExecutionId({}, "res-1"),
        {
          name: "startA",
          input: { text: "hi" },
          contexts: asFixture<ExecutionContextValues>({ tenant: { tenantId: "t-1", weight: 1 } }),
          access: { tenantId: "t-1", ownerId: "owner-1" },
        },
        { operation: ExecutionOperation.Enqueue, threadId: undefined, tenantId: "t-1" },
      ),
    ).rejects.toBe(sealErr);
    expect(deleteByOwner).not.toHaveBeenCalled();
  });
});

describe("enqueue", () => {
  it("handles slot-taken (missing, wrong workflow, wrong start, match) and late outcomes, and skips experiments when absent", async () => {
    const woken: number[] = [];
    const stopListen = remoteChildSignals.onRootQueued(() => {
      woken.push(1);
    });
    try {
      const makeEnq = (
        outcome: unknown,
        foundRow?: QueuedRootExecution,
        withSlot = true,
        existingTurn?: Turn,
      ) => {
        const findByTenantIdAndExecutionId = vi.fn(() => Promise.resolve(foundRow));
        const { parts, StartA, turns } = makeParts({
          experiments: undefined,
          rootQueue: {
            enqueue: vi.fn(() => Promise.resolve(outcome)),
            findByTenantIdAndExecutionId,
          },
          turns: {
            threadOwner: vi
              .fn()
              .mockResolvedValueOnce(undefined)
              .mockResolvedValue({ owner: undefined }),
            findByTenantIdAndRunId: vi.fn(() => Promise.resolve(existingTurn)),
          },
        });
        const run = () =>
          enqueuedAs(parts, {
            start: StartA,
            input: { text: "hi" },
            call: {},
            effect: "app.triggerScheduleNow",
            named: withSlot
              ? (root) => ({
                  ...root,
                  row: { ...root.row, scheduleSlotKey: "app:sched:slot-1" },
                })
              : undefined,
          });
        return { run, turns, findByTenantIdAndExecutionId };
      };

      // slot-taken with undefined executionId must not query findByTenantIdAndExecutionId
      const missingSlot = makeEnq({ kind: "slot-taken", executionId: undefined });
      await expect(missingSlot.run()).rejects.toMatchObject({
        message: expect.stringContaining("app.triggerScheduleNow"),
      });
      expect(missingSlot.findByTenantIdAndExecutionId).not.toHaveBeenCalled();

      // slot-taken with mismatched workflow
      await expect(
        makeEnq(
          { kind: "slot-taken", executionId: "other" },
          baseRow({ executionId: "other", workflow: "wf-other", start: "StartA" }),
        ).run(),
      ).rejects.toBeInstanceOf(IdempotencyError.KeyConflict);

      // slot-taken with matching workflow and mismatched start
      await expect(
        makeEnq(
          { kind: "slot-taken", executionId: "other" },
          baseRow({ executionId: "other", workflow: "wf-a", start: "startOther" }),
        ).run(),
      ).rejects.toBeInstanceOf(IdempotencyError.KeyConflict);

      // non-slot-taken outcome with scheduleSlotKey set must follow its own branch (erased), not keptAnswer
      const erasedSlot = makeEnq({ kind: "erased" }, undefined, true);
      await expect(erasedSlot.run()).rejects.toBeInstanceOf(ExecutionError.Erased);
      expect(erasedSlot.findByTenantIdAndExecutionId).not.toHaveBeenCalled();

      // enqueued outcome with experiments absent succeeds without throwing
      const enqueued = makeEnq({ kind: "enqueued", row: baseRow({ executionId: "new-1" }) });
      const enqAns = await enqueued.run();
      expect(enqAns).toMatchObject({ executionId: "new-1", deduplicated: false });

      // slot-taken with matching row and existing running turn: no replayedWrites, no rootQueued signal
      const matched = baseRow({
        executionId: "match-1",
        start: "StartA",
        status: ExecutionRecordStatus.Running,
      });
      const existing = baseTurn({ runId: "match-1", status: ExecutionRecordStatus.Running });
      const { run: runMatched, turns: matchedTurns } = makeEnq(
        { kind: "slot-taken", executionId: "match-1" },
        matched,
        true,
        existing,
      );
      woken.length = 0;
      const ans = await runMatched();
      expect(ans).toMatchObject({
        executionId: "match-1",
        deduplicated: true,
        status: ExecutionRecordStatus.Running,
      });
      expect(matchedTurns.appendIfRunAbsent).not.toHaveBeenCalled();
      expect(woken).toHaveLength(0);

      // slot-taken without scheduleSlotKey: unreachable error
      await expect(
        makeEnq({ kind: "slot-taken", executionId: "x" }, undefined, false).run(),
      ).rejects.toThrow("slot-taken");

      // late outcome: unreachable error
      await expect(makeEnq({ kind: "late" }, undefined, false).run()).rejects.toThrow("late");

      // replayed open row with existing turn must not run replayedWrites
      const openRow = baseRow({
        executionId: "open-1",
        ownerId: undefined,
        status: ExecutionRecordStatus.Queued,
      });
      const { run: runOpen, turns: openTurns } = makeEnq(
        { kind: "replayed", row: openRow },
        undefined,
        false,
        baseTurn({ runId: "open-1", status: ExecutionRecordStatus.Queued }),
      );
      await runOpen();
      expect(openTurns.appendIfRunAbsent).not.toHaveBeenCalled();
    } finally {
      stopListen();
    }
  });
});

describe("prepared-root", () => {
  const asQueuedParts = (p: ReturnType<typeof makeParts>): QueuedRootParts =>
    asFixture<QueuedRootParts>({
      deps: p.deps,
      clock: { now: () => NOW },
      cancel: {
        deps: p.deps,
        clock: { now: () => NOW },
        leases: p.leases,
        trees: p.trees,
        rootQueue: p.rootQueue,
      },
      moves: {},
    });

  it("returns TREE_OVER when thread creation throws Erased, and releases key only when keyed", async () => {
    const validPayload = JSON.stringify({
      input: { text: "hi" },
      contexts: { tenant: { tenantId: "t-1", weight: 1 } },
    });
    const erased = new ExecutionError.Erased({ scopeKey: "k", effect: "op" });
    const pErased = makeParts({ turns: { createThread: vi.fn(() => Promise.reject(erased)) } });
    const resErased = await preparedRoot(
      asQueuedParts(pErased),
      baseRow({ payload: validPayload }),
      makeLease(),
    );
    expect(resErased).toEqual({ end: TREE_OVER });

    const refusal = new ExecutionError.ThreadOwnerMismatch({
      message: "thread belongs to another owner",
    });
    const pKeyed = makeParts({ turns: { createThread: vi.fn(() => Promise.reject(refusal)) } });
    await preparedRoot(
      asQueuedParts(pKeyed),
      baseRow({ idempotencyKeyDigest: "dig-1", payload: validPayload }),
      makeLease(),
    );
    expect(pKeyed.rootQueue.releaseKey).toHaveBeenCalledWith("t-1", "exec-1");

    const pUnkeyed = makeParts({ turns: { createThread: vi.fn(() => Promise.reject(refusal)) } });
    await preparedRoot(
      asQueuedParts(pUnkeyed),
      baseRow({ idempotencyKeyDigest: undefined, payload: validPayload }),
      makeLease(),
    );
    expect(pUnkeyed.rootQueue.releaseKey).not.toHaveBeenCalled();
  });

  it("endOfUntaken returns undefined on thread refusal and rethrows unknown errors", async () => {
    const refusal = new ExecutionError.ThreadOwnerMismatch({
      message: "thread belongs to another owner",
    });
    const pRefused = makeParts({ turns: { createThread: vi.fn(() => Promise.reject(refusal)) } });
    await expect(endOfUntaken(asQueuedParts(pRefused), baseRow())).resolves.toBeUndefined();

    const boom = new Error("store down");
    const pBoom = makeParts({ turns: { createThread: vi.fn(() => Promise.reject(boom)) } });
    await expect(endOfUntaken(asQueuedParts(pBoom), baseRow())).rejects.toBe(boom);
  });

  it("returns unstarted when bar is unreadable, ensures thread on lost worker, returns marked turn, and returns isHeld", async () => {
    const pBarFail = makeParts({
      leases: { markedOf: vi.fn(() => Promise.reject(new Error("down"))) },
    });
    expect(await preparedRoot(asQueuedParts(pBarFail), baseRow(), makeLease())).toEqual({
      end: { kind: "unstarted" },
    });

    const pLostEnding = makeParts({
      leases: {
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: true, stop: undefined, pause: undefined }),
        ),
      },
      turns: {
        threadOwner: vi.fn(() => Promise.resolve({ owner: "owner-1" })),
      },
    });
    const lostLease = makeLease({
      taken: {
        token: 5,
        previousToken: 4,
      },
    });
    const marked = await preparedRoot(asQueuedParts(pLostEnding), baseRow(), lostLease);
    expect(pLostEnding.turns.createThread).toHaveBeenCalled();
    expect(marked).toMatchObject({ marked: { id: "turn-1" } });

    // held unread/unbegun returns { isHeld: true }
    const pHeld = makeParts({
      leases: {
        pauseOf: vi.fn(() =>
          Promise.resolve({ pause: undefined, hold: { reason: "too many takeovers" } }),
        ),
      },
    });
    const heldRes = await preparedRoot(asQueuedParts(pHeld), baseRow(), lostLease);
    expect(heldRes).toEqual({ isHeld: true });
  });

  it("returns exact end object when start input validation fails", async () => {
    const pBad = makeParts({
      startSchema: z.object({ x: z.number() }),
    });
    const row = baseRow({
      payload: JSON.stringify({
        input: { x: "not-a-number" },
        contexts: { tenant: { tenantId: "t-1", weight: 1 } },
      }),
    });
    const res = await preparedRoot(asQueuedParts(pBad), row, makeLease());
    expect(res).toEqual({ end: { kind: "ended", status: "failed" } });
  });
});

describe("queued-root-end", () => {
  it("parkedEnd handles queuedAgain false/throw and claimParked true/false", async () => {
    const state = { runId: "exec-1", threadId: "th-1", tenantId: "t-1", startedVersion: "1.0.0" };
    const row = baseRow({ claimedAt: NOW });

    // queuedAgain returns false (lease lost) -> undefined, no claimParked
    const graphSpy = vi.spyOn(buildMod, "executionGraphOf").mockReturnValue(
      asFixture<ExecutionGraph>({
        getState: vi.fn(() => Promise.resolve({ createdAt: undefined })),
      }),
    );
    try {
      const pLost = makeParts({
        turns: {
          findByTenantIdAndRunId: vi.fn(() =>
            Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
          ),
          completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.LeaseLost)),
        },
      });
      const resLost = await parkedEnd(
        { deps: pLost.deps, cancel: { leases: pLost.leases, rootQueue: pLost.rootQueue } },
        state,
        row,
        makeLease(),
      );
      expect(resLost).toBeUndefined();
      expect(pLost.rootQueue.parkByTenantIdAndExecutionId).not.toHaveBeenCalled();
    } finally {
      graphSpy.mockRestore();
    }

    // queuedAgain throws -> { kind: "unstarted" }
    const pThrow = makeParts({
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.reject(new Error("boom"))),
      },
    });
    expect(
      await parkedEnd(
        { deps: pThrow.deps, cancel: { leases: pThrow.leases, rootQueue: pThrow.rootQueue } },
        state,
        row,
        makeLease(),
      ),
    ).toEqual({ kind: "unstarted" });

    // queuedAgain true, claimParked true -> undefined
    const pOk = makeParts({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Queued })),
        ),
      },
    });
    expect(
      await parkedEnd(
        { deps: pOk.deps, cancel: { leases: pOk.leases, rootQueue: pOk.rootQueue } },
        state,
        row,
        makeLease(),
      ),
    ).toBeUndefined();

    // queuedAgain true, claimParked false -> { kind: "unstarted" }
    const pParkFail = makeParts({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Queued })),
        ),
      },
      rootQueue: {
        unparkByTenantIdAndExecutionId: vi.fn(() => Promise.reject(new Error("down"))),
      },
    });
    expect(
      await parkedEnd(
        {
          deps: pParkFail.deps,
          cancel: { leases: pParkFail.leases, rootQueue: pParkFail.rootQueue },
        },
        state,
        row,
        makeLease(),
      ),
    ).toEqual({ kind: "unstarted" });
  });

  it("failedStart returns undefined when writtenEnd reports LeaseLost", async () => {
    const p = makeParts({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
        completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.LeaseLost)),
      },
    });
    const state = { runId: "exec-1", threadId: "th-1", tenantId: "t-1", startedVersion: "1.0.0" };
    expect(await failedStart(p.deps, state, new Error("boom"), makeLease())).toBeUndefined();
  });
});

describe("queued-turn", () => {
  it("tolerates missing log when spend cannot be recorded", async () => {
    const turns = { completeIfStatus: vi.fn(() => Promise.resolve(false)) };
    const record = keptAsSpent(
      { turns, log: undefined },
      "turn-1",
      { executionId: "exec-1", tenantId: "t-1", spent: [] },
      () => Promise.resolve(),
    );
    await expect(
      record([
        {
          ...ZERO_USAGE,
          caller: "c",
          model: "m",
          provider: "p",
          inputTokens: 1,
          outputTokens: 1,
          costUsd: usd(1),
          costSource: CostSource.Api,
        },
      ]),
    ).resolves.toBeUndefined();
  });
});
