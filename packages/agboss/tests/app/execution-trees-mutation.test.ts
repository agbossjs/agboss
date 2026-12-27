/**
 * #1356 (mutation shard `a2a-tasks`): where a tree is from its record when the record says what no
 * ordinary run leaves — a stop, an answer with no result to read, a record of a state with no
 * rule of its own — and from a checkpoint at a finish while its record has not answered.
 */
import { MemorySaver } from "../../src/langchain-adapter/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  executionControlOf,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import * as currentOutputModule from "../../src/app/current-output.js";
import * as unbegunRoot from "../../src/app/unbegun-root.js";
import { NotPausedError } from "../../src/run/resume-agent.js";
import {
  cancelExecution,
  executionStateOf,
  type ExecutionTreeParts,
} from "../../src/app/execution-trees.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { CallOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";
import { withReservedExecutionId } from "../../src/app/tree-control.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import {
  Clerk,
  OrderWorkflowStart,
  RecoveryApplication,
  resetRecovery,
  StampedExecutionRecordRepository,
  ReceiptDto,
} from "../infrastructure/fixtures/recovery.workflow.js";

const test = testWith(RecoveryApplication, { storage: "listed" });
const THREAD = "t-1";
const TASK = "task-1";
const tree = { tenantId: "default", rootExecutionId: TASK, threadId: THREAD };

beforeEach(resetRecovery);
afterEach(() => {
  vi.restoreAllMocks();
});

function controlOf(app: TestApp): ExecutionControl {
  const control = executionControlOf(app);
  if (control === undefined) throw new Error("the app has no execution control");
  return control;
}

/** The root's record as the store answers it: `status`, and whatever else the case sets. */
function recordedAs(status: string, extra: Record<string, unknown> = {}): void {
  const record = {
    id: "r-1",
    runId: TASK,
    threadId: THREAD,
    tenantId: "default",
    status,
    route: [],
    ...extra,
  };
  vi.spyOn(StampedExecutionRecordRepository.prototype, "findByTenantIdAndRunId").mockResolvedValue(
    record as never,
  );
}

describe("where a tree is, from a record the run does not leave", () => {
  test("a record a stop ended is stopped", async ({ app }) => {
    await app.ready();
    recordedAs("stopped");

    expect(await controlOf(app).executionStateOf(tree)).toEqual({
      status: DurableExecutionStatus.Stopped,
    });
  });

  test("an answered record with no finish to read is not a finish: running, its record being there", async ({
    app,
  }) => {
    await app.ready();
    recordedAs("answered", { route: [] });

    expect(await controlOf(app).executionStateOf(tree)).toEqual({
      status: DurableExecutionStatus.Running,
    });
  });

  test("a queued record, with no checkpoint, is a tree that began", async ({ app }) => {
    await app.ready();
    recordedAs("queued");

    expect(await controlOf(app).executionStateOf(tree)).toEqual({
      status: DurableExecutionStatus.Running,
    });
  });

  test("a tree whose last checkpoint is at its finish, its record not answered yet, reads finished from it", async ({
    app,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(replyWith(ReceiptDto, { text: "Done." }));
    // the tree's end forgets its checkpoints (#1321d): here it has not got as far
    vi.spyOn(MemorySaver.prototype, "deleteThread").mockResolvedValue(undefined);
    const ended = await execute(
      app,
      OrderWorkflowStart,
      { text: "go" },
      withReservedExecutionId({ threadId: THREAD }, TASK),
    );
    vi.spyOn(
      StampedExecutionRecordRepository.prototype,
      "findByTenantIdAndRunId",
    ).mockResolvedValue(undefined);

    expect(await controlOf(app).executionStateOf(tree)).toEqual({
      status: DurableExecutionStatus.Finished,
      finish: "receipt-workflow-finish",
      output: { text: "Done." },
      spentUsd: ended.spend.totalUsd,
      spentTokens: ended.spend.totalTokens,
    });
  });
});

describe("execution-trees: queued shadow, cancel request, parked/other-workflow, and unseal errors", () => {
  const baseParts = (overrides: Record<string, unknown> = {}): ExecutionTreeParts => {
    const savedRequests: unknown[] = [];
    return asFixture<ExecutionTreeParts>({
      clock: new VirtualClock(new Date("2026-01-05T09:00:00.000Z")),
      live: { abortExecution: vi.fn(() => false) },
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
      leases: {
        find: () => Promise.resolve(undefined),
        tryHold: () => Promise.resolve({ release: () => Promise.resolve() }),
        acquire: () => Promise.resolve({ ok: false }),
        requestCancel: () => Promise.resolve(true),
      },
      paused: {
        find: () => Promise.resolve(undefined),
        findByTenantIdAndThreadId: () => Promise.resolve(undefined),
      },
      trees: {
        saveInTree: (_t: unknown, _k: unknown, v: unknown) => {
          savedRequests.push(v);
          return Promise.resolve();
        },
        saveIfAbsentInTree: (_t: unknown, _k: unknown, v: unknown) => {
          savedRequests.push(v);
          return Promise.resolve(v);
        },
        deleteAllInTree: () => Promise.resolve(),
      },
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
      ...overrides,
    });
  };

  it("isQueued distinguishes running non-shadow, running held shadow, running free shadow, and non-running rows", async () => {
    vi.spyOn(unbegunRoot, "hasCheckpoint").mockResolvedValue(false);
    const bare = { tenantId: "default", rootExecutionId: "r-1", threadId: undefined };

    const queuedRow = baseParts({
      rootQueue: {
        findByTenantIdAndExecutionId: () =>
          Promise.resolve({ status: ExecutionRecordStatus.Queued }),
      },
    });
    expect(await executionStateOf(queuedRow, bare)).toEqual({
      status: DurableExecutionStatus.Running,
    });

    const nonShadow = baseParts({
      rootQueue: {
        findByTenantIdAndExecutionId: () =>
          Promise.resolve({ status: ExecutionRecordStatus.Running, isShadowDryRun: false }),
      },
    });
    expect(await executionStateOf(nonShadow, bare)).toEqual({
      status: DurableExecutionStatus.Running,
    });

    const freeShadow = baseParts({
      rootQueue: {
        findByTenantIdAndExecutionId: () =>
          Promise.resolve({ status: ExecutionRecordStatus.Running, isShadowDryRun: true }),
      },
      leases: {
        tryHold: () => Promise.resolve({ release: () => Promise.resolve() }),
      },
    });
    expect(await executionStateOf(freeShadow, bare)).toEqual({
      status: DurableExecutionStatus.NotStarted,
    });

    const heldShadow = baseParts({
      rootQueue: {
        findByTenantIdAndExecutionId: () =>
          Promise.resolve({ status: ExecutionRecordStatus.Running, isShadowDryRun: true }),
      },
      leases: {
        tryHold: () => Promise.resolve(undefined),
      },
    });
    expect(await executionStateOf(heldShadow, bare)).toEqual({
      status: DurableExecutionStatus.Running,
    });
  });

  it("cancelExecution records threadId only when present and returns Requested for another workflow or Ingress role", async () => {
    const transitions: unknown[] = [];
    const savedValues: unknown[] = [];
    const abortExecution = vi.fn(() => false);
    const findRecord = vi.fn(() =>
      Promise.resolve({
        id: "r",
        runId: "r-1",
        threadId: "t-1",
        tenantId: "default",
        workflow: "orders-workflow",
        status: ExecutionRecordStatus.Paused,
        route: [],
      }),
    );
    const parts = baseParts({
      role: ExecutionRole.Ingress,
      live: { abortExecution },
      trees: {
        saveInTree: (_t: unknown, _k: unknown, v: unknown) => {
          savedValues.push(v);
          return Promise.resolve();
        },
        saveIfAbsentInTree: (_t: unknown, _k: unknown, v: unknown) => {
          savedValues.push(v);
          return Promise.resolve(v);
        },
        deleteAllInTree: () => Promise.resolve(),
      },
      leases: {
        find: () => Promise.resolve(undefined),
        tryHold: () => Promise.resolve({ release: () => Promise.resolve() }),
        requestCancel: (_tree: unknown, transition: unknown) => {
          transitions.push(transition);
          return Promise.resolve(true);
        },
      },
      rootQueue: {
        findByTenantIdAndExecutionId: () => Promise.resolve(undefined),
      },
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: findRecord,
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
    });

    vi.spyOn(unbegunRoot, "hasCheckpoint").mockResolvedValue(false);
    vi.spyOn(currentOutputModule, "currentOutputOf").mockRejectedValue(
      new NotPausedError({ message: "not paused" }),
    );
    expect(
      await cancelExecution(parts, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: undefined,
      }),
    ).toBe(ExecutionCancelOutcome.AwaitingStart);
    expect(transitions[0]).toBeUndefined();
    expect(savedValues[0]).not.toHaveProperty("threadId");
    expect(abortExecution).not.toHaveBeenCalled();

    // threadId undefined with a begun/queued tree returns Requested without entering cancelledAtRest
    findRecord.mockClear();
    vi.spyOn(unbegunRoot, "hasCheckpoint").mockResolvedValueOnce(true);
    const findPausedForBare = vi.fn(() => Promise.resolve(undefined));
    expect(
      await cancelExecution(
        {
          ...parts,
          paused: {
            ...parts.paused,
            find: findPausedForBare,
          },
        },
        {
          tenantId: "default",
          rootExecutionId: "r-1",
          threadId: undefined,
        },
      ),
    ).toBe(ExecutionCancelOutcome.Requested);
    // withdrawnRoot calls findRecord once; cancelledAtRest would call findRecord a second time and touch paused
    expect(findRecord).toHaveBeenCalledTimes(1);
    expect(findPausedForBare).not.toHaveBeenCalled();

    // Ingress leaves a parked tree as Requested
    expect(
      await cancelExecution(parts, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);
    expect(transitions[2]).toBeDefined();
    expect(abortExecution).toHaveBeenCalledWith(
      { tenantId: "default", rootExecutionId: "r-1" },
      "t-1",
    );

    // Non-ingress with no record (running checkpoint only) returns Requested instead of throwing
    vi.spyOn(unbegunRoot, "hasCheckpoint").mockResolvedValueOnce(true);
    const noRecordParts = baseParts({
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
    });
    expect(
      await cancelExecution(noRecordParts, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);

    // Paused run whose paused row disappears before cancelledPaused returns Requested (not Ended)
    vi.spyOn(currentOutputModule, "currentOutputOf").mockResolvedValueOnce({
      status: "paused",
      pending: [],
    } as never);
    const vanishedPauseParts = baseParts({
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              id: "r",
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              workflow: "orders-workflow",
              status: ExecutionRecordStatus.Paused,
              route: [],
            }),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
    });
    expect(
      await cancelExecution(vanishedPauseParts, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);

    // Paused run whose cancel hits a held-for-calls error keeps its bound pending and returns Requested
    vi.spyOn(currentOutputModule, "currentOutputOf").mockResolvedValueOnce({
      status: "paused",
      pending: [],
    } as never);
    const heldPauseParts = baseParts({
      live: {
        abortExecution: vi.fn(() => false),
        moving: <T>(p: Promise<T>) => p,
      },
      trees: {
        findByIdInTree: () => Promise.resolve(undefined),
        saveInTree: () => Promise.resolve(),
        saveIfAbsentInTree: (_t: unknown, _k: unknown, v: unknown) => Promise.resolve(v),
        deleteAllInTree: () => Promise.resolve(),
      },
      paused: {
        find: () =>
          Promise.resolve({
            run: {
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              startedVersion: "1.0.0",
            },
          }),
        findByTenantIdAndThreadId: () => Promise.resolve(undefined),
      },
      leases: {
        find: () => Promise.resolve(undefined),
        hold: () =>
          Promise.reject(
            new ExecutionError.HoldUndoBlocked({
              message: "held",
              cause: new CallOutcomeUnknownError([]),
            }),
          ),
        tryHold: () => Promise.resolve({ release: () => Promise.resolve() }),
        requestCancel: () => Promise.resolve(true),
      },
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              id: "r",
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              workflow: "orders-workflow",
              status: ExecutionRecordStatus.Paused,
              route: [],
            }),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
    });
    expect(
      await cancelExecution(heldPauseParts, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);

    // Another workflow's record is left as Requested
    const otherWf = baseParts({
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              id: "r",
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              workflow: "other-workflow",
              status: ExecutionRecordStatus.Paused,
              route: [],
            }),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
    });
    expect(
      await cancelExecution(otherWf, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);
  });

  it("cancelExecution rethrows non-unseal errors and translates unseal errors into undoBlockedError", async () => {
    const boom = new Error("store offline");
    const offline = baseParts({
      paused: {
        find: () => Promise.reject(boom),
      },
    });
    await expect(
      cancelExecution(offline, { tenantId: "default", rootExecutionId: "r-1", threadId: "t-1" }),
    ).rejects.toBe(boom);

    const sealed = baseParts({
      paused: {
        find: () =>
          Promise.reject(
            new CheckpointUnsealError({
              reason: UnsealReason.KeyLost,
              subject: "a checkpoint value",
            }),
          ),
      },
    });
    await expect(
      cancelExecution(sealed, { tenantId: "default", rootExecutionId: "r-1", threadId: "t-1" }),
    ).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
  });

  it("cancelExecution of a parked tree prefers record.configVersion over state.startedVersion and returns Requested when held for calls", async () => {
    const cancelRequests = await import("../../src/app/cancel-requests.js");
    vi.spyOn(currentOutputModule, "currentOutputOf").mockRejectedValue(
      new NotPausedError({ message: "not paused" }),
    );
    const endHeldSpy = vi.spyOn(cancelRequests, "endHeld").mockResolvedValue(
      asFixture<Awaited<ReturnType<typeof cancelRequests.endHeld>>>({
        status: ExecutionStatus.Cancelled,
      }),
    );

    const withVersion = baseParts({
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              id: "r",
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              workflow: "orders-workflow",
              status: ExecutionRecordStatus.Paused,
              configVersion: "2.0.0",
              route: [],
            }),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
      live: {
        abortExecution: vi.fn(() => false),
        moving: <T>(p: Promise<T>) => p,
      },
    });
    expect(
      await cancelExecution(withVersion, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Ended);
    expect(endHeldSpy.mock.calls[0]?.[1]?.startedVersion).toBe("2.0.0");

    endHeldSpy.mockClear();
    const withoutVersion = baseParts({
      deps: {
        config: { name: "orders-workflow", version: "1.0.0" },
        turns: {
          findByTenantIdAndRunId: () =>
            Promise.resolve({
              id: "r",
              runId: "r-1",
              threadId: "t-1",
              tenantId: "default",
              workflow: "orders-workflow",
              status: ExecutionRecordStatus.Paused,
              route: [],
            }),
        },
        checkpointer: { getTuple: () => Promise.resolve(undefined) },
      },
      live: {
        abortExecution: vi.fn(() => false),
        moving: <T>(p: Promise<T>) => p,
      },
    });
    expect(
      await cancelExecution(withoutVersion, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Ended);
    expect(endHeldSpy.mock.calls[0]?.[1]?.startedVersion).toBe("1.0.0");

    endHeldSpy.mockRejectedValueOnce(
      new ExecutionError.HoldUndoBlocked({
        message: "held",
        cause: new CallOutcomeUnknownError([]),
      }),
    );
    expect(
      await cancelExecution(withoutVersion, {
        tenantId: "default",
        rootExecutionId: "r-1",
        threadId: "t-1",
      }),
    ).toBe(ExecutionCancelOutcome.Requested);
  });
});
