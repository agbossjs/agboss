import { usd } from "../../src/units/index.js";
/**
 * #633 (unwind shard) — a tree taken over mid-undo (`unwinding-takeover.ts`, #340 PR 4) and a
 * pass's root unwind (`tree-unwind.ts`) on their own: with the mark the undo is finished under the
 * new lease and logged, the lease released whatever happens; without it nothing ends; the sweep's
 * take is a takeover that skips a root whose record ended, `true` either way; and a pass without
 * compensation parts gets no root unwind.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../src/app/app-deps.js";
import type { CancelParts } from "../../src/app/cancel-requests.js";
import type { ExecutionLeases, HeldExecutionLease } from "../../src/app/execution-leases.js";
import { unwindingDeps } from "../../src/app/tree-unwind.js";
import { UndoingLease } from "../../src/app/lease-undos.js";
import { BeginUndoAnswer, UndoScope } from "../../src/infrastructure/execution-undo.js";
import type { FrameLease } from "../../src/flow/context/frame.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { endedUnwindingAtTake, endUnwindingIfFree } from "../../src/app/unwinding-takeover.js";
import { CompensationReason } from "../../src/flow/compensation.js";
import {
  markUnwinding,
  UNWINDING_KEY,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import type { Turn, TurnRecords } from "../../src/turns/index.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const mocks = vi.hoisted(() => ({
  endedWithoutPass: vi.fn(),
  unwoundTree: vi.fn(),
  withTreeOrigin: vi.fn(),
}));

vi.mock("../../src/app/ended-tree.js", () => ({ endedWithoutPass: mocks.endedWithoutPass }));
vi.mock("../../src/app/tree-origin.js", () => ({ withTreeOrigin: mocks.withTreeOrigin }));
vi.mock("../../src/app/compensation/root-unwind.js", () => ({ unwoundTree: mocks.unwoundTree }));

const STATE = {
  runId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  startedVersion: "1",
  turnId: "tern-1",
};
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

const FAILED_TURN: Turn = {
  id: "tern-1",
  runId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  workflow: "desk-workflow",
  createdAt: "2026-11-20T10:00:00.000Z",
  task: "",
  replyWith: "",
  status: "failed",
  stopReason: "",
  route: [],
  steps: [],
  costUsd: usd(0),
  promptVersion: "",
  modelVersion: "",
  replayOf: null,
  configVersion: null,
  configHash: null,
};

function leaseOf() {
  const release = vi.fn(() => Promise.resolve());
  const signal = new AbortController().signal;
  const lease: HeldExecutionLease = {
    tenantId: "acme",
    leaseExecutionId: "root-1",
    scopeKey: "acme:root-1",
    rootExecutionId: "root-1",
    token: 1,
    storedToken: 1,
    trustedUntil: Number.POSITIVE_INFINITY,
    isYielded: false,
    signal,
    assertHeld: () => undefined,
    renewNow: () => Promise.resolve(),
    renew: () => Promise.resolve(),
    enterStep: () => Promise.resolve(() => undefined),
    afterEachRenewal: () => undefined,
    whenCancelFound: () => undefined,
    stopAfterStep: () => undefined,
    beforeEachStep: () => undefined,
    stoppedAfterStep: undefined,
    yieldWhile: (wait) => wait(),
    leaveToExpire: () => undefined,
    release,
  };
  return { lease, release, signal };
}

function partsOf(lease?: HeldExecutionLease) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const warn = vi.fn();
  const tryHold = vi.fn((_tree: unknown, _take: unknown) => Promise.resolve(lease));
  const log: FrameworkLog = { info: vi.fn(), warn, error: vi.fn() };
  const leases: ExecutionLeases = {
    tryHold,
    hold: () => Promise.reject(new Error("not held here")),
    requestCancel: () => Promise.resolve(true),
    isCancelRequested: () => Promise.resolve(false),
    requestStop: () => Promise.resolve(true),
    stopOf: () => Promise.resolve(undefined),
    markedOf: () => Promise.resolve({ isCancelRequested: false }),
    requestPause: () => Promise.resolve(),
    unpause: () => Promise.resolve(),
    pauseOf: () => Promise.resolve({}),
    raiseFrameworkHold: () => Promise.reject(new Error("no hold here")),
    clearFrameworkHold: () => Promise.resolve(),
    listFrameworkHolds: () => Promise.resolve({ items: [] }),
    recordSteer: () => Promise.reject(new Error("no steer here")),
  };
  const deps: Partial<AppDeps> = {
    log,
    pause: undefined,
    turns: {
      byIds: (_ids: readonly string[]): Promise<Turn[]> => Promise.resolve([FAILED_TURN]),
    } as TurnRecords,
  };
  const wired: Partial<CancelParts> = { trees, leases, deps: deps as AppDeps };
  const parts = wired as CancelParts;
  return { parts, trees, warn, tryHold };
}

const marked = (trees: InMemoryExecutionTreeRepository) =>
  markUnwinding(
    { trees, tree: TREE, key: UNWINDING_KEY },
    { reason: CompensationReason.ExecutionFailed, cause: { name: "Error", message: "declined" } },
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withTreeOrigin.mockImplementation((_deps: unknown, state: object) =>
    Promise.resolve({ ...state, origin: "mesh" }),
  );
  mocks.endedWithoutPass.mockImplementation(
    (_parts: unknown, _state: unknown, end: { cause: Error }) =>
      Promise.resolve({ error: end.cause, isEnded: true }),
  );
});

describe("#633: a lease taken of a tree mid-undo", () => {
  it("with the mark: the undo finished under the new lease, logged, its error; the lease released", async () => {
    const { lease, release, signal } = leaseOf();
    const { parts, trees, warn } = partsOf();
    await marked(trees);

    const error = await endedUnwindingAtTake(parts, STATE, lease);

    expect((error as Error | undefined)?.message).toBe("declined");
    expect(mocks.endedWithoutPass.mock.calls[0]?.[2]).toMatchObject({ signal, lease });
    expect(warn).toHaveBeenCalledWith(
      "compensation.recovered",
      "execution root-1 is recovered: its automatic undo goes on, the undos done are skipped",
      { executionId: "root-1", tenantId: "acme" },
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("no mark: nothing ended, nothing logged; the lease released", async () => {
    const { lease, release } = leaseOf();
    const { parts, warn } = partsOf();

    expect(await endedUnwindingAtTake(parts, STATE, lease)).toBeUndefined();
    expect(mocks.endedWithoutPass).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("the undo throws: the lease released all the same", async () => {
    const { lease, release } = leaseOf();
    const { parts, trees } = partsOf();
    await marked(trees);
    mocks.endedWithoutPass.mockRejectedValue(new Error("store down"));

    await expect(endedUnwindingAtTake(parts, STATE, lease)).rejects.toThrow("store down");
    expect(release).toHaveBeenCalledOnce();
  });
});

describe("#633: the sweep's take of a root mid-undo", () => {
  it("a takeover for the undo, skipping a root whose record ended; true", async () => {
    const { lease } = leaseOf();
    const { parts, trees, tryHold } = partsOf(lease);
    await marked(trees);

    expect(await endUnwindingIfFree(parts, STATE)).toBe(true);
    const take = tryHold.mock.calls[0]?.[1] as {
      reason: string;
      isTakeover: boolean;
      isReading: boolean;
      isOver: () => Promise<boolean>;
    };
    expect(tryHold.mock.calls[0]?.[0]).toEqual(TREE);
    expect([take.reason, take.isTakeover, take.isReading, await take.isOver()]).toEqual([
      LeaseTakeoverReason.Unwinding,
      true,
      true,
      true,
    ]);
    expect(mocks.endedWithoutPass).toHaveBeenCalledOnce();
    // #1614: the origin is read once the tree is held, and its end goes on with it
    expect(mocks.withTreeOrigin).toHaveBeenCalledAfter(tryHold);
    expect(mocks.endedWithoutPass.mock.calls[0]?.[1]).toEqual({ ...STATE, origin: "mesh" });
  });

  it("a checkpoint that cannot be read: the undo needs it, so it rejects, nothing ended, the lease released", async () => {
    const { lease, release } = leaseOf();
    const { parts, trees } = partsOf(lease);
    await marked(trees);
    const damaged = new Error("the checkpoint row is damaged");
    mocks.withTreeOrigin.mockRejectedValueOnce(damaged);

    await expect(endUnwindingIfFree(parts, STATE)).rejects.toBe(damaged);
    expect(mocks.endedWithoutPass).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it("held elsewhere: nothing read, nothing ended here; true", async () => {
    const { parts } = partsOf(undefined);

    expect(await endUnwindingIfFree(parts, STATE)).toBe(true);
    expect(mocks.withTreeOrigin).not.toHaveBeenCalled();
    expect(mocks.endedWithoutPass).not.toHaveBeenCalled();
  });
});

describe("#633: a pass's root unwind", () => {
  it("no compensation parts: the deps as they are", () => {
    const deps = { compensation: undefined } as AppDeps;

    expect(
      unwindingDeps(deps, STATE, {
        signal: new AbortController().signal,
        lease: {} as never,
        undo: {},
      }),
    ).toBe(deps);
  });

  it("with them: the root unwind ends with the undo's error and keeps its records", async () => {
    mocks.unwoundTree.mockResolvedValue({
      error: new Error("undone"),
      compensations: [{ status: "x" }],
    });
    const deps: AppDeps = {
      compensation: {
        timeout: 1,
        trees: { findByIdInTree: vi.fn(() => Promise.resolve(undefined)) },
        registry: { enterRoot: () => () => undefined },
      },
    } as never;
    const undo = {};

    const leased = unwindingDeps(deps, STATE, {
      signal: new AbortController().signal,
      lease: {} as never,
      undo,
    });
    const error = await leased.compensation?.rootUnwind?.(new Error("declined"));

    expect((error as Error).message).toBe("undone");
    expect(undo).toEqual({ compensations: [{ status: "x" }] });
  });
});

class TestUndoingLease extends UndoingLease {
  readonly lostCalled = vi.fn((): never => {
    throw new Error("lease-lost-called");
  });
  readonly #held: ExecutionLease;

  constructor(repository: ExecutionLeaseRepository, held: ExecutionLease) {
    super({ repository, events: { emit: () => undefined } as never }, TREE, {
      token: held.token,
      takenOverFrom: held.takenOverFrom,
    });
    this.#held = held;
  }

  protected override heldNow(): ExecutionLease | undefined {
    return this.#held;
  }

  protected override lost(): never {
    return this.lostCalled();
  }
}

describe("UndoingLease", () => {
  const held = {
    rootExecutionId: "root-1",
    token: 7,
    holderInstanceId: "inst-1",
    takenOverFrom: undefined,
  } as ExecutionLease;
  const req = { undoId: "u".repeat(64), scope: UndoScope.Tree };

  it("calls lost when beginUndo returns LeaseLost and returns other answers", async () => {
    const beginUndo = vi
      .fn()
      .mockResolvedValueOnce(BeginUndoAnswer.Begun)
      .mockResolvedValueOnce(BeginUndoAnswer.LeaseLost);
    const repo = { beginUndo, finishUndo: vi.fn(), markedOf: vi.fn() } as never;
    const lease = new TestUndoingLease(repo, held) as TestUndoingLease & FrameLease;

    await expect(lease.beginUndo(TREE, req)).resolves.toBe(BeginUndoAnswer.Begun);
    expect(lease.lostCalled).not.toHaveBeenCalled();

    await expect(lease.beginUndo(TREE, req)).rejects.toThrow("lease-lost-called");
    expect(lease.lostCalled).toHaveBeenCalledOnce();
  });

  it("calls lost when finishUndo returns false", async () => {
    const finishUndo = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const repo = { beginUndo: vi.fn(), finishUndo, markedOf: vi.fn() } as never;
    const lease = new TestUndoingLease(repo, held) as TestUndoingLease & FrameLease;

    await expect(lease.finishUndo(TREE, req.undoId)).resolves.toBeUndefined();
    expect(lease.lostCalled).not.toHaveBeenCalled();

    await expect(lease.finishUndo(TREE, req.undoId)).rejects.toThrow("lease-lost-called");
    expect(lease.lostCalled).toHaveBeenCalledOnce();
  });
});
