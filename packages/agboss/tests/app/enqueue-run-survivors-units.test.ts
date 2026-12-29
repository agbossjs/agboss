/**
 * Unit tests for surviving and uncovered mutants in the `root-queue-run` shard:
 * `remote/root-parked`, `cancel-queued-record`, `cancel-queued`, `known-thread`,
 * `parked-roots`, `pause-queued`, `root-moves`, `run-queued-root`, `unbegun-root`,
 * `unpause-unbegun`, `application/foreground-calls`, and `application/thread-routes`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as workflowKeysMod from "../../src/flow/runtime/workflow-keys.js";
import * as versionsMod from "../../src/run/versions.js";
import * as buildMod from "../../src/flow/runtime/build.js";
import * as runBudgetsMod from "../../src/run/run-budgets.js";
import { WorkflowStartTextDto } from "../../src/dto/standard/framework.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { z } from "zod";
import { unparkedLeftRoots } from "../../src/app/remote/root-parked.js";
import { endedRecord, endOfStatus } from "../../src/app/cancel-queued-record.js";
import { interruptedQueued, withdrawnRoot } from "../../src/app/cancel-queued.js";
import { knownThreadOf } from "../../src/app/known-thread.js";
import type { RecoverRootParts } from "../../src/app/recover-root.js";
import type { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import type { ParkedRootParts } from "../../src/app/parked-roots.js";
import { liftedToQueue, pausedQueued, unpausedQueued } from "../../src/app/pause-queued.js";
import { claimParked, rootBarOf } from "../../src/app/parked-roots.js";
import { rootMovesOf } from "../../src/app/root-moves.js";
import { queuedRootRunnerOf, type QueuedRootParts } from "../../src/app/run-queued-root.js";
import {
  hasCheckpoint,
  isUnbegun,
  lookedAtQueued,
  queuedAgain,
} from "../../src/app/unbegun-root.js";
import { requeuedUnbegun } from "../../src/app/unpause-unbegun.js";
import { InterruptMode, PauseRequestState } from "../../src/app/interrupt-types.js";
import { InterruptKind } from "../../src/app/interrupt-requests.js";
import type { CancelCommand } from "../../src/app/cancel-paused.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import type { BuiltApp } from "../../src/app/create-app.js";
import type {
  QueuedRootExecution,
  QueuedRootsOfThread,
} from "../../src/infrastructure/root-execution-queue.repository.js";
import type { ExecutionLeases, HeldExecutionLease } from "../../src/app/execution-leases.js";
import { intakeOf } from "../../src/application/foreground-calls.js";
import { routesOf } from "../../src/application/thread-routes.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { ExecutionGraph } from "../../src/flow/runtime/build.js";
import type { WorkflowJoinKeys } from "../../src/flow/runtime/workflow-keys.js";
import type { QueuedInterruptParts } from "../../src/app/cancel-queued.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import type { PassBudgets } from "../../src/run/run-budgets.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { RecordEnd, StatusTrigger, ThreadStatus, type Turn } from "../../src/turns/index.js";
import { ms, usd } from "../../src/units/index.js";
import { variantAccount } from "../../src/experiments/experiment-spend.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const STATE = { runId: "exec-1", threadId: "th-1", tenantId: "t-1", startedVersion: "1.0.0" };
let activeCheckpointAt: string | undefined;

beforeEach(() => {
  activeCheckpointAt = undefined;
  vi.spyOn(versionsMod, "executionVersions").mockReturnValue({
    promptVersion: "p",
    modelVersion: "m",
    configVersion: "1.0.0",
    configHash: "h",
  });
  vi.spyOn(workflowKeysMod, "joinKeysOf").mockReturnValue(
    asFixture<WorkflowJoinKeys>({ configHash: "h" }),
  );
  vi.spyOn(buildMod, "executionGraphOf").mockImplementation(() =>
    asFixture<ExecutionGraph>({
      getState: vi.fn(() => Promise.resolve({ createdAt: activeCheckpointAt })),
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});
const CMD: CancelCommand = {
  kind: InterruptKind.Cancel,
  mode: InterruptMode.Immediate,
  ownerId: "owner-1",
  reason: "stop it",
};

const baseRow = (over: Partial<QueuedRootExecution> = {}): QueuedRootExecution => ({
  tenantId: "t-1",
  executionId: "exec-1",
  threadId: "th-1",
  ownerId: "owner-1",
  workflow: "wf-a",
  start: "startA",
  status: ExecutionRecordStatus.Queued,
  payload: JSON.stringify({
    input: { text: "hi" },
    contexts: { tenant: { tenantId: "t-1", weight: 1 }, execution: {} },
  }),
  tenantWeight: 1,
  queuedAt: NOW,
  ...over,
});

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

const makeWorld = (
  over: {
    turns?: Record<string, unknown>;
    rootQueue?: Record<string, unknown>;
    leases?: Record<string, unknown>;
    trees?: Record<string, unknown>;
    checkpointCreatedAt?: string | undefined;
    log?: { warn: ReturnType<typeof vi.fn> };
    moves?: Record<string, unknown>;
    observer?: Record<string, unknown>;
    version?: string;
  } = {},
) => {
  const log = over.log ?? { warn: vi.fn() };
  const turns = {
    findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
    appendIfRunAbsent: vi.fn(() => Promise.resolve({ turn: baseTurn(), isNew: true })),
    createThread: vi.fn(() => Promise.resolve()),
    threadOwner: vi.fn(() => Promise.resolve({ owner: "owner-1" })),
    hasThread: vi.fn(() => Promise.resolve(false)),
    completeIfStatus: vi.fn(() => Promise.resolve(true)),
    completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.Written)),
    byIds: vi.fn(() => Promise.resolve([])),
    findOpenRootsByThread: vi.fn(() => Promise.resolve([])),
    ...over.turns,
  };
  const queueSpies = {
    findParked: vi.fn(() => Promise.resolve({ items: [], nextCursor: undefined })),
    findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
    findOpenByThread: vi.fn(() => Promise.resolve([])),
    withdrawQueuedByExecutionId: vi.fn(() => Promise.resolve(true)),
    parkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)),
    unparkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)),
    requeueIfClaimed: vi.fn(() => Promise.resolve(true)),
    releaseKey: vi.fn(() => Promise.resolve()),
    ...over.rootQueue,
  };
  const rootQueue = asFixture<RootExecutionQueueRepository>(queueSpies);
  const leaseSpies = {
    markedOf: vi.fn(() =>
      Promise.resolve({ isCancelRequested: false, stop: undefined, pause: undefined }),
    ),
    pauseOf: vi.fn(() => Promise.resolve({ pause: undefined, hold: undefined })),
    unpause: vi.fn(() => Promise.resolve()),
    tryHold: vi.fn(() => Promise.resolve(makeLease())),
    hold: vi.fn(() => Promise.resolve(makeLease())),
    requestCancel: vi.fn(() => Promise.resolve()),
    raiseFrameworkHold: vi.fn(() =>
      Promise.resolve({ reason: "look", heldAt: NOW.toISOString(), heldByBuildId: "b-1" }),
    ),
    ...over.leases,
  };
  const leases = asFixture<ExecutionLeases>(leaseSpies);
  const trees = asFixture<ExecutionTreeRepository>({
    get: vi.fn(() => Promise.resolve(undefined)),
    set: vi.fn(() => Promise.resolve()),
    saveIfAbsentInTree: vi.fn(() => Promise.resolve(true)),
    findByIdInTree: vi.fn(() => Promise.resolve(undefined)),
    deleteAllInTree: vi.fn(() => Promise.resolve()),
    ...over.trees,
  });
  activeCheckpointAt = over.checkpointCreatedAt;
  const getState = vi.fn(() => Promise.resolve({ createdAt: activeCheckpointAt }));
  class StartA {
    readonly tag = "startA";
  }
  const deps = asFixture<AppDeps>({
    config: { name: "wf-a", version: over.version ?? "1.0.0", defaults: {}, agents: {} },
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
    budgetLedger: new InMemoryCostLedgerRepository(),
    clock: { now: () => NOW },
    steering: { clock: { now: () => NOW } },
    graph: {
      workflow: "wf-a",
      getState,
      nodes: new Map([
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
    },
    registry: {
      tools: new Map(),
      agents: new Map(),
      models: new Map(),
      routers: new Map(),
      evaluators: new Map(),
    },
    pause: { checkpointer: {}, pauses: { findByTenantIdAndPauseId: vi.fn() } },
    executionBudgets: [],
    budgets: [],
    observer: {
      onExecutionStart: vi.fn(() => Promise.resolve()),
      onExecutionEnd: vi.fn(() => Promise.resolve()),
      onExecutionPause: vi.fn(() => Promise.resolve()),
      ...over.observer,
    },
  });
  const moves = asFixture<QueuedRootParts["moves"]>({
    first: vi.fn(() => Promise.resolve({ status: "finished" })),
    resume: vi.fn(() => Promise.resolve({ status: "finished" })),
    ...over.moves,
  });
  const cancel = asFixture<QueuedRootParts["cancel"]>({
    deps,
    clock: { now: () => NOW },
    leases,
    trees,
    rootQueue,
    log,
  });
  const queuedParts: QueuedRootParts = { deps, moves, cancel };
  return {
    deps,
    turns,
    rootQueue,
    queueSpies,
    leases,
    leaseSpies,
    trees,
    log,
    moves,
    cancel,
    queuedParts,
    getState,
  };
};

describe("remote/root-parked", () => {
  it("leaves paused rows alone and unparks non-paused rows", async () => {
    const pausedRow = baseRow({ executionId: "r-paused", status: ExecutionRecordStatus.Paused });
    const unpausedRow = baseRow({ executionId: "r-free", status: ExecutionRecordStatus.Paused });
    const w = makeWorld({
      rootQueue: {
        findParked: vi.fn(() =>
          Promise.resolve({ items: [pausedRow, unpausedRow], nextCursor: undefined }),
        ),
        unparkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)),
      },
      leases: {
        markedOf: vi.fn((tree: { rootExecutionId: string }) =>
          Promise.resolve({
            isCancelRequested: false,
            stop: undefined,
            pause: tree.rootExecutionId === "r-paused" ? { at: NOW } : undefined,
          }),
        ),
      },
    });
    await unparkedLeftRoots({
      queue: w.rootQueue,
      leases: w.leases,
      log: asFixture<FrameworkLog>(w.log),
    });
    expect(w.queueSpies.unparkByTenantIdAndExecutionId).toHaveBeenCalledTimes(1);
    expect(w.queueSpies.unparkByTenantIdAndExecutionId).toHaveBeenCalledWith("t-1", "r-free");
    expect(w.leaseSpies.markedOf).toHaveBeenCalledTimes(3);
  });
});

describe("cancel-queued-record", () => {
  it("returns 'over' for terminal non-cancelled statuses and 'ended' when record vanishes or is newly appended", async () => {
    expect(endOfStatus(ExecutionRecordStatus.Answered)).toBe("over");

    const wVanished = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(baseTurn())),
        completeIfStatus: vi.fn(() => Promise.resolve(false)),
        byIds: vi.fn(() => Promise.resolve([])),
      },
    });
    expect(await endedRecord(wVanished.deps, baseRow(), CMD)).toBe("ended");

    const wNew = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
        appendIfRunAbsent: vi.fn(() => Promise.resolve({ turn: baseTurn(), isNew: true })),
      },
    });
    expect(await endedRecord(wNew.deps, baseRow(), CMD)).toBe("ended");
  });
});

describe("cancel-queued", () => {
  it("withdrawnRoot returns false for running rows and true for withdrawn shadow rows", async () => {
    const wRun = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    expect(
      await withdrawnRoot(
        asFixture<QueuedInterruptParts>(wRun.cancel),
        { tenantId: "t-1", rootExecutionId: "exec-1" },
        CMD,
      ),
    ).toBe(false);
    expect(wRun.turns.findByTenantIdAndRunId).not.toHaveBeenCalled();

    const wShadow = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ isShadowDryRun: true })),
        ),
        withdrawQueuedByExecutionId: vi.fn(() => Promise.resolve(true)),
      },
    });
    expect(
      await withdrawnRoot(
        asFixture<QueuedInterruptParts>(wShadow.cancel),
        { tenantId: "t-1", rootExecutionId: "exec-1" },
        CMD,
      ),
    ).toBe(true);
    expect(wShadow.turns.appendIfRunAbsent).not.toHaveBeenCalled();
  });

  it("interruptedQueued withdraws shadows separately, falls back to config.version, settles running row for queued record, and leaves a resting root", async () => {
    const shadow = baseRow({ executionId: "sh-1", isShadowDryRun: true });
    const runningRow = baseRow({ executionId: "run-1", status: ExecutionRecordStatus.Running });
    const queuedTurn = baseTurn({ id: "t-q", runId: "q-1", status: ExecutionRecordStatus.Queued });
    const pausedTurn = baseTurn({
      id: "t-a",
      runId: "a-1",
      status: ExecutionRecordStatus.Paused,
    });
    let openCalls = 0;
    const w = makeWorld({
      version: "2.3.4",
      rootQueue: {
        findOpenByThread: vi.fn(() => {
          openCalls += 1;
          return Promise.resolve(openCalls === 1 ? [shadow] : [runningRow]);
        }),
        withdrawQueuedByExecutionId: vi.fn((_t: string, id: string) =>
          Promise.resolve(id === "sh-1"),
        ),
        findByTenantIdAndExecutionId: vi.fn((_t: string, id: string) =>
          Promise.resolve(
            id === "q-1"
              ? baseRow({ executionId: "q-1", status: ExecutionRecordStatus.Running })
              : undefined,
          ),
        ),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn((_t: string, id: string) => {
          if (id === "run-1")
            return Promise.resolve(
              baseTurn({
                runId: "run-1",
                status: ExecutionRecordStatus.Running,
                configVersion: undefined,
              }),
            );
          if (id === "q-1") return Promise.resolve(queuedTurn);
          return Promise.resolve(undefined);
        }),
        findOpenRootsByThread: vi.fn(() => Promise.resolve([queuedTurn, pausedTurn])),
      },
    });
    const res = await interruptedQueued(
      asFixture<QueuedInterruptParts>(w.cancel),
      { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
      CMD,
    );
    expect(w.queueSpies.withdrawQueuedByExecutionId).toHaveBeenCalledWith("t-1", "sh-1");
    expect(w.turns.appendIfRunAbsent).not.toHaveBeenCalled();
    // running row with undefined configVersion uses deps.config.version and requests cancel; q-1 row is running so requested, not endedLeftover
    expect(res).toEqual({ withdrawn: 0, requested: 2 });
    expect(w.turns.findByTenantIdAndRunId).not.toHaveBeenCalledWith("t-1", "a-1");
  });

  it("interruptedQueued covers settledWithdrawn returning none and settledRecord returning none", async () => {
    // 1. withdrawn row whose record is live (queued) but vanished before requested() looks -> "none" (withdrawn: 0, requested: 0)
    const liveRow = baseRow({ executionId: "w-1", status: ExecutionRecordStatus.Queued });
    const wLive = makeWorld({
      rootQueue: {
        findOpenByThread: vi.fn(() => Promise.resolve([liveRow])),
        withdrawQueuedByExecutionId: vi.fn(() => Promise.resolve(true)),
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
      },
      turns: {
        findByTenantIdAndRunId: vi
          .fn()
          .mockResolvedValueOnce(
            baseTurn({ id: "t-w1", runId: "w-1", status: ExecutionRecordStatus.Queued }),
          )
          .mockResolvedValueOnce(
            baseTurn({ id: "t-w1", runId: "w-1", status: ExecutionRecordStatus.Queued }),
          )
          .mockResolvedValueOnce(undefined),
        completeIfStatus: vi.fn(() => Promise.resolve(false)),
        byIds: vi.fn(() =>
          Promise.resolve([
            baseTurn({ id: "t-w1", runId: "w-1", status: ExecutionRecordStatus.Queued }),
          ]),
        ),
      },
    });
    expect(
      await interruptedQueued(
        asFixture<QueuedInterruptParts>(wLive.cancel),
        { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
        CMD,
      ),
    ).toEqual({ withdrawn: 0, requested: 0 });
    expect(wLive.leaseSpies.requestCancel).toHaveBeenCalled();

    // 2. queued record with no row where endedLeftover returns false -> "none"
    const leftoverTurn = baseTurn({
      id: "t-l1",
      runId: "l-1",
      status: ExecutionRecordStatus.Queued,
    });
    const wLeft = makeWorld({
      rootQueue: {
        findOpenByThread: vi.fn(() => Promise.resolve([])),
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
      },
      turns: {
        findOpenRootsByThread: vi.fn(() => Promise.resolve([leftoverTurn])),
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(
            baseTurn({ id: "t-l1", runId: "l-1", status: ExecutionRecordStatus.Answered }),
          ),
        ),
      },
    });
    expect(
      await interruptedQueued(
        asFixture<QueuedInterruptParts>(wLeft.cancel),
        { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
        CMD,
      ),
    ).toEqual({ withdrawn: 0, requested: 0 });
  });
});

describe("known-thread", () => {
  it("rethrows non-UnknownThread errors and non-thread-refusal errors from ensuredThread", async () => {
    const boom = new Error("db failed");
    const w = makeWorld({
      turns: {
        threadOwner: vi.fn(() => Promise.reject(boom)),
      },
    });
    const check = knownThreadOf(w.deps, w.rootQueue);
    await expect(check({ tenantId: "t-1", threadId: "th-1", ownerId: "o" })).rejects.toBe(boom);
    expect(w.queueSpies.findOpenByThread).not.toHaveBeenCalled();

    const ensureErr = new Error("createThread failed");
    const w2 = makeWorld({
      turns: {
        threadOwner: vi.fn(() => Promise.resolve(undefined)),
        createThread: vi.fn(() => Promise.reject(ensureErr)),
      },
      rootQueue: {
        findOpenByThread: vi.fn(() => Promise.resolve([baseRow()])),
      },
    });
    await expect(
      knownThreadOf(
        w2.deps,
        w2.rootQueue,
      )({ tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" }),
    ).rejects.toBe(ensureErr);
  });
});

describe("parked-roots", () => {
  it("returns 'none' when unmarked and requeues only when not paused and claimedAt is set", async () => {
    const w = makeWorld();
    expect(await rootBarOf(w.leases, baseRow())).toBe("none");

    // paused + claimedAt set -> no requeue
    const wPaused = makeWorld({
      leases: {
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: false, stop: undefined, pause: { at: NOW } }),
        ),
      },
      rootQueue: { parkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)) },
    });
    expect(
      await claimParked(asFixture<ParkedRootParts>(wPaused.cancel), baseRow({ claimedAt: NOW })),
    ).toBe(true);
    expect(wPaused.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    // not paused + claimedAt undefined -> no requeue
    const wNoClaim = makeWorld({
      rootQueue: { unparkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)) },
    });
    expect(
      await claimParked(
        asFixture<ParkedRootParts>(wNoClaim.cancel),
        baseRow({ claimedAt: undefined }),
      ),
    ).toBe(true);
    expect(wNoClaim.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    // not paused + claimedAt set -> requeues
    const wReq = makeWorld({
      rootQueue: { unparkByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(false)) },
    });
    expect(
      await claimParked(asFixture<ParkedRootParts>(wReq.cancel), baseRow({ claimedAt: NOW })),
    ).toBe(true);
    expect(wReq.queueSpies.requeueIfClaimed).toHaveBeenCalledWith("t-1", "exec-1", NOW);
  });
});

describe("pause-queued", () => {
  it("handles unclaimed/claimed record writes, missing row after park, and keeps Pausing over Paused", async () => {
    const mark = vi.fn(() => Promise.resolve());
    const running = baseRow({ executionId: "r-run", status: ExecutionRecordStatus.Running });
    const queued = baseRow({ executionId: "r-q", status: ExecutionRecordStatus.Queued });
    const vanished = baseRow({ executionId: "r-gone", status: ExecutionRecordStatus.Queued });
    const callOrder: string[] = [];
    const w = makeWorld({
      rootQueue: {
        findOpenByThread: vi.fn(() => Promise.resolve([running, queued, vanished])),
        findByTenantIdAndExecutionId: vi.fn((_t: string, id: string) => {
          if (id === "r-run") return Promise.resolve(running);
          if (id === "r-q") return Promise.resolve(queued);
          return Promise.resolve(undefined);
        }),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)),
        appendIfRunAbsent: vi.fn((record: { runId: string }) => {
          callOrder.push(`append:${record.runId}`);
          return Promise.resolve({ turn: baseTurn({ runId: record.runId }), isNew: true });
        }),
      },
    });
    const orderedMark = vi.fn((tree: { rootExecutionId: string }) => {
      callOrder.push(`mark:${tree.rootExecutionId}`);
      return Promise.resolve();
    });
    const res = await pausedQueued(
      { deps: w.deps, leases: w.leases, rootQueue: w.rootQueue },
      { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
      orderedMark,
    );
    expect(res.state).toBe(PauseRequestState.Pausing);
    // running row must NOT have recordBeforeWithdrawal called before mark
    expect(w.turns.appendIfRunAbsent).not.toHaveBeenCalledWith(
      expect.objectContaining({ runId: "r-run" }),
    );
    expect(w.turns.appendIfRunAbsent).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "r-q" }),
    );
    // unclaimed row's record must be written before mark
    expect(callOrder.indexOf("append:r-q")).toBeLessThan(callOrder.indexOf("mark:r-q"));

    const wOnlyGone = makeWorld({
      rootQueue: {
        findOpenByThread: vi.fn(() => Promise.resolve([vanished])),
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(undefined)),
      },
      turns: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)) },
    });
    const resGone = await pausedQueued(
      {
        deps: wOnlyGone.deps,
        leases: wOnlyGone.leases,
        rootQueue: wOnlyGone.rootQueue,
      },
      { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
      mark,
    );
    expect(resGone.state).toBe(PauseRequestState.NotRunning);
  });

  it("liftedToQueue omits absent actor/reason and includes provided ones", async () => {
    const w = makeWorld();
    await liftedToQueue({ leases: w.leases, rootQueue: w.rootQueue }, baseRow(), {});
    const firstArg = (w.leaseSpies.unpause.mock.calls as unknown[][])[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(Object.hasOwn(firstArg, "actor")).toBe(false);
    expect(Object.hasOwn(firstArg, "reason")).toBe(false);

    await liftedToQueue({ leases: w.leases, rootQueue: w.rootQueue }, baseRow(), {
      ownerId: "op-1",
      reason: "done",
    });
    const secondArg = (w.leaseSpies.unpause.mock.calls as unknown[][])[1]?.[1] as Record<
      string,
      unknown
    >;
    expect(secondArg.actor).toBe("op-1");
    expect(secondArg.reason).toBe("done");
  });

  it("unpausedQueued skips unpaused unparked rows, keeps executionIds, lifts parked-or-marked, and keeps earliest row on tie", async () => {
    const skipped = baseRow({ executionId: "r-skip", queuedAt: new Date(100) });
    const wSkip = makeWorld({
      rootQueue: { findOpenByThread: vi.fn(() => Promise.resolve([skipped])) },
    });
    const skipRes = await unpausedQueued(
      { deps: wSkip.deps, leases: wSkip.leases, rootQueue: wSkip.rootQueue },
      { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
      {},
    );
    expect(skipRes.executionIds.has("r-skip")).toBe(true);
    expect(Object.hasOwn(skipRes, "output")).toBe(false);

    const rLate = baseRow({
      executionId: "r-late",
      status: ExecutionRecordStatus.Paused,
      queuedAt: new Date(200),
    });
    const rFirst = baseRow({
      executionId: "r-first",
      status: ExecutionRecordStatus.Paused,
      queuedAt: new Date(100),
    });
    const rTie = baseRow({
      executionId: "r-tie",
      status: ExecutionRecordStatus.Queued,
      queuedAt: new Date(100),
    });
    const wLift = makeWorld({
      rootQueue: { findOpenByThread: vi.fn(() => Promise.resolve([rLate, rFirst, rTie])) },
      leases: {
        pauseOf: vi.fn((tree: { rootExecutionId: string }) =>
          Promise.resolve({
            pause: tree.rootExecutionId === "r-tie" ? { at: NOW } : undefined,
            hold: undefined,
          }),
        ),
      },
    });
    const liftRes = await unpausedQueued(
      { deps: wLift.deps, leases: wLift.leases, rootQueue: wLift.rootQueue },
      { tenantId: "t-1", threadId: "th-1", ownerId: "owner-1" },
      {},
    );
    expect(liftRes.output?.executionId).toBe("r-first");
    expect(wLift.leaseSpies.unpause).toHaveBeenCalledTimes(3);
  });
});

describe("root-moves", () => {
  it("wires deps and leases into lookAtLeft", async () => {
    const w = makeWorld();
    const moves = rootMovesOf(asFixture<RecoverRootParts & QueuedRootParts>(w.queuedParts));
    const heldLease = makeLease();
    w.leaseSpies.tryHold.mockResolvedValueOnce(heldLease);
    await moves.lookAtLeft(baseTurn({ status: ExecutionRecordStatus.Running }), "look", true);
    expect(w.leaseSpies.raiseFrameworkHold).toHaveBeenCalled();
  });
});

describe("run-queued-root", () => {
  it("passes isReading and take metadata, handles unopened marked roots, variant accounts, unreadable bars, handedOver and unanswered errors", async () => {
    // 1. tryHold receives isReading: true and takeover reason; variant account passed to budgets
    const w = makeWorld({
      turns: {
        appendIfRunAbsent: vi.fn(() => Promise.resolve({ turn: baseTurn(), isNew: true })),
        completeIfStatus: vi.fn(() => Promise.resolve(true)),
      },
      moves: {
        first: vi.fn(() => Promise.resolve({ status: "finished" })),
      },
    });
    const variantRow = baseRow({
      experimentId: "exp-1",
      variantId: "var-b",
      payload: JSON.stringify({
        input: { text: "hi" },
        contexts: { tenant: { tenantId: "t-1", weight: 1 }, execution: {} },
      }),
    });
    const budgetSpy = vi
      .spyOn(runBudgetsMod, "openExecutionBudgets")
      .mockResolvedValue(
        asFixture<PassBudgets>({ meter: { record: vi.fn(), check: vi.fn() }, records: [] }),
      );
    const runner = queuedRootRunnerOf(w.queuedParts);
    expect(await runner(variantRow)).toEqual({ kind: "ended", status: "answered" });
    expect(w.leaseSpies.tryHold).toHaveBeenCalledWith(
      { tenantId: "t-1", rootExecutionId: "exec-1" },
      expect.objectContaining({ reason: LeaseTakeoverReason.Recovered, isReading: true }),
    );
    expect(budgetSpy).toHaveBeenCalledWith(
      w.deps,
      expect.objectContaining({ executionId: "exec-1" }),
      [],
      [variantAccount("exp-1", "var-b")],
    );

    // 2. unopened marked root: isMovedHere true calls onExecutionStart + endCancelled; false calls endOfMoved
    const lostLease = makeLease({
      taken: {
        token: 5,
        previousToken: 4,
      },
    });
    const onExecutionStart = vi.fn(() => Promise.resolve());
    const wMarked = makeWorld({
      observer: { onExecutionStart },
      leases: {
        tryHold: vi.fn(() => Promise.resolve(lostLease)),
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: true, stop: undefined, pause: undefined }),
        ),
      },
      turns: {
        completeIfStatus: vi.fn(() => Promise.resolve(true)),
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(baseTurn())),
      },
    });
    await queuedRootRunnerOf(wMarked.queuedParts)(baseRow());
    expect(onExecutionStart).toHaveBeenCalled();

    // 3. bar becomes undefined after preparedRoot -> { kind: "unstarted" }
    let barCall = 0;
    const wBar = makeWorld({
      leases: {
        markedOf: vi.fn(() => {
          barCall += 1;
          if (barCall === 2) return Promise.reject(new Error("down"));
          return Promise.resolve({ isCancelRequested: false, stop: undefined, pause: undefined });
        }),
      },
    });
    expect(await queuedRootRunnerOf(wBar.queuedParts)(baseRow())).toEqual({ kind: "unstarted" });

    // 4. bar becomes undefined on second check inside runUnderLease -> { kind: "unstarted" }
    let barCall2 = 0;
    const wBar2 = makeWorld({
      leases: {
        markedOf: vi.fn(() => {
          barCall2 += 1;
          if (barCall2 === 3) return Promise.reject(new Error("down"));
          return Promise.resolve({ isCancelRequested: false, stop: undefined, pause: undefined });
        }),
      },
    });
    expect(await queuedRootRunnerOf(wBar2.queuedParts)(baseRow())).toEqual({ kind: "unstarted" });

    // 5. bar is paused inside runUnderLease -> calls parkedEnd
    let barCall3 = 0;
    const wPaused = makeWorld({
      leases: {
        markedOf: vi.fn(() => {
          barCall3 += 1;
          return Promise.resolve({
            isCancelRequested: false,
            stop: undefined,
            pause: barCall3 >= 2 ? { at: NOW } : undefined,
          });
        }),
      },
    });
    await queuedRootRunnerOf(wPaused.queuedParts)(baseRow());
    expect(wPaused.queueSpies.parkByTenantIdAndExecutionId).toHaveBeenCalled();
    expect(wPaused.turns.completeIfStatus).not.toHaveBeenCalled();

    // 6. handed over throws inside runTaken -> returns undefined without releasing lease
    const release = vi.fn(() => Promise.resolve());
    const wHanded = makeWorld({
      leases: { tryHold: vi.fn(() => Promise.resolve(makeLease({ release }))) },
      moves: {
        first: vi.fn(() =>
          Promise.reject(new ExecutionLeaseLostError({ rootExecutionId: "exec-1" })),
        ),
      },
    });
    expect(await queuedRootRunnerOf(wHanded.queuedParts)(baseRow())).toBeUndefined();
    expect(release).not.toHaveBeenCalled();

    // 7. unanswered store error before first checkpoint -> returns { kind: "unstarted" }
    const timeoutErr = new StoreError.CallTimeout({
      message: "timed out",
      store: "Turns",
      operation: "append",
      source: StoreOutcomeSource.Framework,
      timeout: ms(10),
    });
    const wTimeout = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(baseTurn())),
        completeIfStatus: vi.fn(() => Promise.resolve(true)),
      },
      moves: {
        first: vi.fn(() => Promise.reject(timeoutErr)),
      },
    });
    expect(await queuedRootRunnerOf(wTimeout.queuedParts)(baseRow())).toEqual({
      kind: "unstarted",
    });

    // 8. non-handed-over failure where failedStart returns undefined -> throws treeLostError, outer catch returns undefined without releasing lease
    const lostEndRelease = vi.fn(() => Promise.resolve());
    const boom = new Error("non-store failure");
    const wLostEnd = makeWorld({
      leases: { tryHold: vi.fn(() => Promise.resolve(makeLease({ release: lostEndRelease }))) },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
        completeIfStatus: vi.fn(() => Promise.resolve(true)),
        completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.LeaseLost)),
      },
      moves: {
        first: vi.fn(() => Promise.reject(boom)),
      },
    });
    expect(await queuedRootRunnerOf(wLostEnd.queuedParts)(baseRow())).toBeUndefined();
    expect(lostEndRelease).not.toHaveBeenCalled();

    // 9. preparedRoot throws (via createThread on lost worker):
    // 9a. unanswered store error -> { kind: "unstarted" } and releases lease
    const prepTimeoutRelease = vi.fn(() => Promise.resolve());
    const wPrepTimeout = makeWorld({
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(
            makeLease({
              taken: { token: 5, previousToken: 4 },
              release: prepTimeoutRelease,
            }),
          ),
        ),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() => Promise.resolve(baseTurn())),
        threadOwner: vi.fn(() => Promise.resolve(undefined)),
        createThread: vi.fn(() => Promise.reject(timeoutErr)),
      },
    });
    expect(await queuedRootRunnerOf(wPrepTimeout.queuedParts)(baseRow())).toEqual({
      kind: "unstarted",
    });
    expect(prepTimeoutRelease).toHaveBeenCalledTimes(1);

    // 9b. non-store non-handed-over error -> rethrows and releases lease
    const prepBoomRelease = vi.fn(() => Promise.resolve());
    const prepBoom = new Error("createThread hard failure");
    const wPrepBoom = makeWorld({
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(
            makeLease({
              taken: { token: 5, previousToken: 4 },
              release: prepBoomRelease,
            }),
          ),
        ),
      },
      turns: {
        threadOwner: vi.fn(() => Promise.resolve(undefined)),
        createThread: vi.fn(() => Promise.reject(prepBoom)),
      },
    });
    await expect(queuedRootRunnerOf(wPrepBoom.queuedParts)(baseRow())).rejects.toBe(prepBoom);
    expect(prepBoomRelease).toHaveBeenCalledTimes(1);

    // 9c. handed-over error from preparedRoot -> returns undefined without releasing lease
    const prepHandedRelease = vi.fn(() => Promise.resolve());
    const wPrepHanded = makeWorld({
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(
            makeLease({
              taken: { token: 5, previousToken: 4 },
              release: prepHandedRelease,
            }),
          ),
        ),
      },
      turns: {
        threadOwner: vi.fn(() => Promise.resolve(undefined)),
        createThread: vi.fn(() =>
          Promise.reject(new ExecutionLeaseLostError({ rootExecutionId: "exec-1" })),
        ),
      },
    });
    expect(await queuedRootRunnerOf(wPrepHanded.queuedParts)(baseRow())).toBeUndefined();
    expect(prepHandedRelease).not.toHaveBeenCalled();
  });
});

describe("unbegun-root", () => {
  it("checks hasCheckpoint and isUnbegun accurately", async () => {
    const wNo = makeWorld({ checkpointCreatedAt: undefined });
    expect(await hasCheckpoint(wNo.deps, { tenantId: "t-1", rootExecutionId: "exec-1" })).toBe(
      false,
    );
    const wYes = makeWorld({ checkpointCreatedAt: NOW.toISOString() });
    expect(await hasCheckpoint(wYes.deps, { tenantId: "t-1", rootExecutionId: "exec-1" })).toBe(
      true,
    );

    const wMissing = makeWorld({
      turns: { findByTenantIdAndRunId: vi.fn(() => Promise.resolve(undefined)) },
    });
    expect(await isUnbegun(wMissing.deps, STATE)).toBe(false);

    const wDone = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Answered })),
        ),
      },
    });
    expect(await isUnbegun(wDone.deps, STATE)).toBe(false);
  });

  it("queuedAgain checks status, checkpoint, lease-loss, context, handed-over, and rethrows other errors", async () => {
    const wNotRunning = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Queued })),
        ),
      },
    });
    expect(await queuedAgain(wNotRunning.deps, STATE, makeLease())).toBe(true);
    expect(wNotRunning.turns.completeUnderLease).not.toHaveBeenCalled();

    const wHasCk = makeWorld({
      checkpointCreatedAt: NOW.toISOString(),
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    expect(await queuedAgain(wHasCk.deps, STATE, makeLease())).toBe(true);
    expect(wHasCk.turns.completeUnderLease).not.toHaveBeenCalled();

    const wOk = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
        completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.Written)),
      },
    });
    expect(await queuedAgain(wOk.deps, STATE, makeLease())).toBe(true);
    expect(wOk.turns.completeUnderLease).toHaveBeenCalledWith(
      "turn-1",
      expect.objectContaining({ status: ExecutionRecordStatus.Queued }),
      { toStatus: ThreadStatus.ExternallyPaused, trigger: StatusTrigger.Pause },
      expect.anything(),
    );

    const wLost = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
        completeUnderLease: vi.fn(() => Promise.resolve(RecordEnd.LeaseLost)),
      },
    });
    expect(await queuedAgain(wLost.deps, STATE, makeLease())).toBe(false);

    const wHanded = makeWorld({
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    const handedLease = makeLease({
      enterStep: vi.fn(() =>
        Promise.reject(new ExecutionLeaseLostError({ rootExecutionId: "exec-1" })),
      ),
    });
    expect(await queuedAgain(wHanded.deps, STATE, handedLease)).toBe(false);

    const boom = new Error("store down");
    const errLease = makeLease({ enterStep: vi.fn(() => Promise.reject(boom)) });
    await expect(queuedAgain(wHanded.deps, STATE, errLease)).rejects.toBe(boom);
  });

  it("lookedAtQueued handles missing row, non-open row, held, tryHold undefined/isTakeover:false, begun with lost worker, and parked vs unparked", async () => {
    const recovery = { reason: LeaseTakeoverReason.Recovered, isTakeover: true };

    const wMissing = makeWorld();
    expect(
      await lookedAtQueued(
        {
          deps: wMissing.deps,
          rootQueue: wMissing.rootQueue,
          leases: asFixture<ExecutionLeases>(wMissing.leases),
          trees: wMissing.trees,
        },
        STATE,
        recovery,
      ),
    ).toEqual({ isLeft: false });

    const wDone = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Answered })),
        ),
      },
    });
    expect(
      await lookedAtQueued(
        {
          deps: wDone.deps,
          rootQueue: wDone.rootQueue,
          leases: asFixture<ExecutionLeases>(wDone.leases),
          trees: wDone.trees,
        },
        STATE,
        recovery,
      ),
    ).toEqual({ isLeft: false });
    expect(wDone.leaseSpies.tryHold).not.toHaveBeenCalled();

    const wHeld = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(baseRow())),
      },
      leases: {
        pauseOf: vi.fn(() => Promise.resolve({ pause: undefined, hold: { reason: "held" } })),
      },
    });
    expect(
      await lookedAtQueued(
        {
          deps: wHeld.deps,
          rootQueue: wHeld.rootQueue,
          leases: asFixture<ExecutionLeases>(wHeld.leases),
          trees: wHeld.trees,
        },
        STATE,
        recovery,
      ),
    ).toEqual({ isLeft: true });
    expect(wHeld.leaseSpies.tryHold).not.toHaveBeenCalled();

    const wLocked = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(baseRow())),
      },
      leases: { tryHold: vi.fn(() => Promise.resolve(undefined)) },
    });
    expect(
      await lookedAtQueued(
        {
          deps: wLocked.deps,
          rootQueue: wLocked.rootQueue,
          leases: asFixture<ExecutionLeases>(wLocked.leases),
          trees: wLocked.trees,
        },
        STATE,
        recovery,
      ),
    ).toEqual({ isLeft: true });
    expect(wLocked.leaseSpies.tryHold).toHaveBeenCalledWith(
      { tenantId: "t-1", rootExecutionId: "exec-1" },
      { reason: LeaseTakeoverReason.Recovered, isTakeover: false },
    );

    const wParkedMoved = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi
          .fn()
          .mockResolvedValueOnce(baseRow({ status: ExecutionRecordStatus.Paused }))
          .mockResolvedValueOnce(baseRow({ status: ExecutionRecordStatus.Queued })),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    await lookedAtQueued(
      {
        deps: wParkedMoved.deps,
        rootQueue: wParkedMoved.rootQueue,
        leases: asFixture<ExecutionLeases>(wParkedMoved.leases),
        trees: wParkedMoved.trees,
      },
      STATE,
      recovery,
    );
    expect(wParkedMoved.turns.completeUnderLease).not.toHaveBeenCalled();

    // parked row that vanishes before parkedPutRight re-reads must not throw or call completeUnderLease
    const wParkedGone = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi
          .fn()
          .mockResolvedValueOnce(baseRow({ status: ExecutionRecordStatus.Paused }))
          .mockResolvedValueOnce(undefined),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    await lookedAtQueued(
      {
        deps: wParkedGone.deps,
        rootQueue: wParkedGone.rootQueue,
        leases: asFixture<ExecutionLeases>(wParkedGone.leases),
        trees: wParkedGone.trees,
      },
      STATE,
      recovery,
    );
    expect(wParkedGone.turns.completeUnderLease).not.toHaveBeenCalled();

    // unparked row with claimedAt undefined must not call requeueIfClaimed
    const wUnclaimed = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Queued, claimedAt: undefined })),
        ),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Queued })),
        ),
      },
    });
    await lookedAtQueued(
      {
        deps: wUnclaimed.deps,
        rootQueue: wUnclaimed.rootQueue,
        leases: asFixture<ExecutionLeases>(wUnclaimed.leases),
        trees: wUnclaimed.trees,
      },
      STATE,
      recovery,
    );
    expect(wUnclaimed.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    // isStopped === true (unreadable mark) with claimedAt set must not call putRight/requeueIfClaimed
    const wStopped = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running, claimedAt: NOW })),
        ),
      },
      leases: {
        markedOf: vi.fn(() => Promise.reject(new Error("unreadable"))),
      },
    });
    await lookedAtQueued(
      {
        deps: wStopped.deps,
        rootQueue: wStopped.rootQueue,
        leases: asFixture<ExecutionLeases>(wStopped.leases),
        trees: wStopped.trees,
      },
      STATE,
      recovery,
    );
    expect(wStopped.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    // isBegun === true with lease.taken undefined must release lease and omit it
    const begunNoTakenRelease = vi.fn(() => Promise.resolve());
    const wBegunNoTaken = makeWorld({
      checkpointCreatedAt: NOW.toISOString(),
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running, claimedAt: NOW })),
        ),
      },
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(makeLease({ taken: undefined, release: begunNoTakenRelease })),
        ),
      },
    });
    const begunNoTakenRes = await lookedAtQueued(
      {
        deps: wBegunNoTaken.deps,
        rootQueue: wBegunNoTaken.rootQueue,
        leases: asFixture<ExecutionLeases>(wBegunNoTaken.leases),
        trees: wBegunNoTaken.trees,
      },
      STATE,
      recovery,
    );
    expect(begunNoTakenRes).toEqual({ isLeft: false });
    expect(begunNoTakenRelease).toHaveBeenCalledTimes(1);
    expect(wBegunNoTaken.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    // isBegun === true with lease.taken.previousToken undefined must release lease and omit it
    const begunNoPrevRelease = vi.fn(() => Promise.resolve());
    const wBegunNoPrev = makeWorld({
      checkpointCreatedAt: NOW.toISOString(),
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running, claimedAt: NOW })),
        ),
      },
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(
            makeLease({
              taken: { token: 5, previousToken: undefined },
              release: begunNoPrevRelease,
            }),
          ),
        ),
      },
    });
    const begunNoPrevRes = await lookedAtQueued(
      {
        deps: wBegunNoPrev.deps,
        rootQueue: wBegunNoPrev.rootQueue,
        leases: asFixture<ExecutionLeases>(wBegunNoPrev.leases),
        trees: wBegunNoPrev.trees,
      },
      STATE,
      recovery,
    );
    expect(begunNoPrevRes).toEqual({ isLeft: false });
    expect(begunNoPrevRelease).toHaveBeenCalledTimes(1);
    expect(wBegunNoPrev.queueSpies.requeueIfClaimed).not.toHaveBeenCalled();

    const wBegunLost = makeWorld({
      checkpointCreatedAt: NOW.toISOString(),
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() => Promise.resolve(baseRow())),
      },
      leases: {
        tryHold: vi.fn(() =>
          Promise.resolve(
            makeLease({
              taken: {
                token: 5,
                previousToken: 4,
              },
            }),
          ),
        ),
      },
    });
    const begunRes = await lookedAtQueued(
      {
        deps: wBegunLost.deps,
        rootQueue: wBegunLost.rootQueue,
        leases: asFixture<ExecutionLeases>(wBegunLost.leases),
        trees: wBegunLost.trees,
      },
      STATE,
      recovery,
    );
    expect(begunRes.isLeft).toBe(false);
    expect(begunRes.isLeft ? undefined : begunRes.lease).toBeDefined();
  });
});

describe("unpause-unbegun", () => {
  it("guards terminal rows, unpaused rows, held rows, and begun rows", async () => {
    const wTerm = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Answered })),
        ),
      },
    });
    expect(
      await requeuedUnbegun(
        {
          deps: wTerm.deps,
          leases: wTerm.leases,
          rootQueue: wTerm.rootQueue,
        },
        STATE,
        undefined,
        {},
      ),
    ).toBeUndefined();
    expect(wTerm.leaseSpies.hold).not.toHaveBeenCalled();

    const wGoneAfterHold = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi
          .fn()
          .mockResolvedValueOnce(baseRow({ status: ExecutionRecordStatus.Running }))
          .mockResolvedValueOnce(undefined),
      },
    });
    expect(
      await requeuedUnbegun(
        {
          deps: wGoneAfterHold.deps,
          leases: wGoneAfterHold.leases,
          rootQueue: wGoneAfterHold.rootQueue,
        },
        STATE,
        undefined,
        {},
      ),
    ).toBeUndefined();
    expect(wGoneAfterHold.leaseSpies.markedOf).not.toHaveBeenCalled();

    const wUnpaused = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running })),
        ),
      },
      leases: {
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: false, stop: undefined, pause: undefined }),
        ),
      },
    });
    expect(
      await requeuedUnbegun(
        {
          deps: wUnpaused.deps,
          leases: wUnpaused.leases,
          rootQueue: wUnpaused.rootQueue,
        },
        STATE,
        undefined,
        {},
      ),
    ).toBeUndefined();
    expect(wUnpaused.leaseSpies.pauseOf).not.toHaveBeenCalled();

    const wHeld = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running })),
        ),
      },
      leases: {
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: false, stop: undefined, pause: { at: NOW } }),
        ),
        pauseOf: vi.fn(() => Promise.resolve({ pause: { at: NOW }, hold: { reason: "held" } })),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    expect(
      await requeuedUnbegun(
        {
          deps: wHeld.deps,
          leases: wHeld.leases,
          rootQueue: wHeld.rootQueue,
        },
        STATE,
        undefined,
        {},
      ),
    ).toBeUndefined();
    expect(wHeld.turns.findByTenantIdAndRunId).not.toHaveBeenCalled();

    let ckCalls = 0;
    const wBegun = makeWorld({
      rootQueue: {
        findByTenantIdAndExecutionId: vi.fn(() =>
          Promise.resolve(baseRow({ status: ExecutionRecordStatus.Running })),
        ),
      },
      leases: {
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: false, stop: undefined, pause: { at: NOW } }),
        ),
        pauseOf: vi.fn(() => Promise.resolve({ pause: { at: NOW }, hold: undefined })),
      },
      turns: {
        findByTenantIdAndRunId: vi.fn(() =>
          Promise.resolve(baseTurn({ status: ExecutionRecordStatus.Running })),
        ),
      },
    });
    vi.spyOn(buildMod, "executionGraphOf").mockImplementation(() => {
      ckCalls += 1;
      return asFixture<ExecutionGraph>({
        getState: vi.fn(() =>
          Promise.resolve({ createdAt: ckCalls >= 2 ? NOW.toISOString() : undefined }),
        ),
      });
    });
    expect(
      await requeuedUnbegun(
        {
          deps: wBegun.deps,
          leases: wBegun.leases,
          rootQueue: wBegun.rootQueue,
        },
        STATE,
        undefined,
        {},
      ),
    ).toBeUndefined();
  });
});

describe("application/foreground-calls", () => {
  it("wakes the recovery sweep with the recorded resume result", async () => {
    const recorded = { executionId: "exec-1", tenantId: "t-1", threadId: "th-1" };
    const wake = vi.fn();
    const workflow = asFixture<BuiltApp>({
      app: { enqueue: vi.fn(), enqueueResume: vi.fn(() => Promise.resolve(recorded)) },
    });
    const intake = intakeOf(new Map(), workflow, () => Promise.resolve(workflow), wake);
    const out = await intake.enqueueResume({ pauseId: "p-1", decision: {} });
    expect(out).toBe(recorded);
    expect(wake).toHaveBeenCalledWith(recorded);
  });
});

describe("application/thread-routes", () => {
  const makeApp = (name: string, hasThread = false, pause?: Record<string, unknown>) => {
    const findPause = vi.fn(() => Promise.resolve(pause));
    const app = asFixture<BuiltApp>({
      deps: {
        config: { name },
        turns: { hasThread: vi.fn(() => Promise.resolve(hasThread)) },
        pause:
          pause === undefined ? undefined : { pauses: { findByTenantIdAndPauseId: findPause } },
      },
    });
    return { app, findPause };
  };

  it("handles invalid key text, anyOwner forwarding, single-workflow shortcut, missing pause seam, and child vs root pauses", async () => {
    const findOpenByThread = vi.fn<(roots: QueuedRootsOfThread) => Promise<QueuedRootExecution[]>>(
      () => Promise.resolve([]),
    );
    const { app: first } = makeApp("wf-a", false);
    const { app: second } = makeApp("wf-b", false);

    // invalid tenantId / threadId returns first without querying stores
    const r = routesOf([first, second], first, { findOpenByThread });
    expect(await r.ofThread("bad\u0000thread", "t-1", { ownerId: "o" })).toBe(first);
    expect(first.deps.turns.hasThread).not.toHaveBeenCalled();

    // invalid ownerId skips rootQueue lookup
    expect(await r.ofThread("th-1", "t-1", { ownerId: "bad\u0000owner" })).toBe(first);
    expect(findOpenByThread).not.toHaveBeenCalled();

    // undefined ownerId still queries rootQueue (not rejected as invalid key text)
    await r.ofThread("th-1", "t-1", { ownerId: undefined, anyOwner: true });
    expect(findOpenByThread).toHaveBeenCalledTimes(2);
    findOpenByThread.mockClear();

    // anyOwner omitted when false/undefined, included when true
    await r.ofThread("th-1", "t-1", { ownerId: "o" });
    expect(Object.hasOwn(findOpenByThread.mock.calls[0]?.[0] ?? {}, "anyOwner")).toBe(false);
    findOpenByThread.mockClear();
    await r.ofThread("th-1", "t-1", { ownerId: "o", anyOwner: true });
    expect(findOpenByThread.mock.calls[0]?.[0]).toMatchObject({ anyOwner: true });

    // single workflow skips rootQueue lookup
    findOpenByThread.mockClear();
    const rOne = routesOf([first], first, { findOpenByThread });
    expect(await rOne.ofThread("th-1", "t-1", { ownerId: "o" })).toBe(first);
    expect(findOpenByThread).not.toHaveBeenCalled();

    // ofPause: invalid tenant returns first without querying pauses
    const { app: pFirst, findPause: findFirstPause } = makeApp("wf-a", false, {
      workflow: "wf-a",
      executionId: "child-1",
      rootExecutionId: "root-1",
      threadId: "th-root",
    });
    const rPause = routesOf([pFirst, second], pFirst, { findOpenByThread });
    expect(await rPause.ofPause("p-1", "bad\u0000tenant")).toBe(pFirst);
    expect(findFirstPause).not.toHaveBeenCalled();

    // ofPause: missing pause seam returns first
    expect(await r.ofPause("p-1", "t-1")).toBe(first);

    // ofPause: child pause routes by root thread
    const { app: pSecond } = makeApp("wf-b", true);
    const rChild = routesOf([pFirst, pSecond], pFirst, { findOpenByThread });
    expect(await rChild.ofPause("p-1", "t-1")).toBe(pSecond);

    // ofPause: root pause routes by pause.workflow
    const { app: pRoot } = makeApp("wf-a", false, {
      workflow: "wf-b",
      executionId: "root-1",
      rootExecutionId: "root-1",
      threadId: "th-root",
    });
    const rRoot = routesOf([pRoot, second], pRoot, { findOpenByThread });
    expect(await rRoot.ofPause("p-1", "t-1")).toBe(second);

    // ofPause: unknown pause falls back to first
    const { app: pNone } = makeApp("wf-a", false, undefined);
    const rNone = routesOf([pNone, second], pNone, { findOpenByThread });
    expect(await rNone.ofPause("p-missing", "t-1")).toBe(pNone);
  });
});
