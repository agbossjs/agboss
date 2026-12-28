/**
 * Unit tests for `src/app/take-end.ts`: `asHandOverOf`, strict pre-pass checks (`isBeforePass`),
 * `isFirstPass` forwarding, frozen fallback, and `begunPartsEnded` (empty, clean, held, failed).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { TreeMoveParts, TreeState } from "../../src/app/tree-move-types.js";
import { ExecutionStatus, type ExecutionOutput } from "../../src/app/types.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { CallOutcomeUnknownError } from "../../src/flow/runtime/hold-errors.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { UNWINDING_KEY } from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  endCancelled: vi.fn(),
  endedAtTake: vi.fn(),
  frozenOutputOf: vi.fn(),
  partsEndedAtTake: vi.fn(),
  readableParts: vi.fn(),
  undoTakeoverOf: vi.fn(),
  endedWithoutPass: vi.fn(),
  endedUnwindingAtTake: vi.fn(),
  undoHeld: vi.fn(),
  heldUndoOutputOf: vi.fn(),
}));

vi.mock("../../src/app/cancel-requests.js", () => ({
  endCancelled: mocks.endCancelled,
  endedAtTake: mocks.endedAtTake,
}));
vi.mock("../../src/app/external-pause.js", () => ({
  frozenOutputOf: mocks.frozenOutputOf,
}));
vi.mock("../../src/app/compensation/begun-parts.js", () => ({
  partsEndedAtTake: mocks.partsEndedAtTake,
}));
vi.mock("../../src/app/undo-takeover.js", () => ({
  readableParts: mocks.readableParts,
  undoTakeoverOf: mocks.undoTakeoverOf,
}));
vi.mock("../../src/app/ended-tree.js", () => ({
  endedWithoutPass: mocks.endedWithoutPass,
}));
vi.mock("../../src/app/unwinding-takeover.js", () => ({
  endedUnwindingAtTake: mocks.endedUnwindingAtTake,
}));
vi.mock("../../src/app/held-undo.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/held-undo.js")>()),
  undoHeld: mocks.undoHeld,
  heldUndoOutputOf: mocks.heldUndoOutputOf,
}));

import { asHandOverOf, endedAtTakeOf } from "../../src/app/take-end.js";

const STATE: TreeState = {
  tenantId: "acme",
  threadId: "thread-1",
  runId: "root-1",
  startedVersion: "1.0.0",
};

const STOPPED = asFixture<ExecutionOutput>({ status: ExecutionStatus.Stopped });
const CANCELLED = asFixture<ExecutionOutput>({ status: ExecutionStatus.Cancelled });

function makeLease(undos?: readonly string[]) {
  const signal = new AbortController().signal;
  const release = vi.fn(() => Promise.resolve());
  const undoMarksOf = vi.fn(() => Promise.resolve(undos === undefined ? undefined : { undos }));
  const lease = asFixture<HeldExecutionLease>({ signal, release, undoMarksOf });
  return { lease, signal, release, undoMarksOf };
}

function makeParts(overrides?: {
  cancelKey?: unknown;
  unwindingKey?: unknown;
  markedOf?: { isCancelRequested: boolean; stop?: unknown; undos?: readonly unknown[] };
  pauseOf?: { pause?: unknown; hold?: unknown };
  turn?: { threadId: string; status: string } | undefined;
  findTurnRejects?: Error;
}) {
  const findByIdInTree = vi.fn((_tree: unknown, key: string) => {
    if (key === CANCEL_REQUEST_KEY) return Promise.resolve(overrides?.cancelKey);
    if (key === UNWINDING_KEY) return Promise.resolve(overrides?.unwindingKey);
    return Promise.resolve(undefined);
  });
  const findByTenantIdAndRunId = vi.fn(() =>
    overrides?.findTurnRejects === undefined
      ? Promise.resolve(overrides?.turn)
      : Promise.reject(overrides.findTurnRejects),
  );
  const markedOf = vi.fn(() =>
    Promise.resolve(overrides?.markedOf ?? { isCancelRequested: false }),
  );
  const pauseOf = vi.fn(() => Promise.resolve(overrides?.pauseOf ?? {}));
  const deps = { turns: { findByTenantIdAndRunId } };
  const trees = { findByIdInTree };
  const leases = { markedOf, pauseOf };
  const parts = asFixture<TreeMoveParts>({ deps, trees, leases, isLook: false });
  return { parts, deps, trees, leases, findByIdInTree, findByTenantIdAndRunId };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readableParts.mockImplementation((parts: TreeMoveParts) => Promise.resolve(parts));
  mocks.undoTakeoverOf.mockReturnValue(undefined);
  mocks.heldUndoOutputOf.mockImplementation((_p: unknown, _s: unknown, error: unknown) => {
    throw error;
  });
});

describe("take-end: asHandOverOf", () => {
  it("passes through handed-over, undo-held, and hold errors unchanged", () => {
    const handedOver = new ExecutionLeaseLostError({ rootExecutionId: "other" });
    const hold = new CallOutcomeUnknownError([]);
    const undoHeld = new ExecutionError.HoldUndoBlocked({ message: "held", cause: hold });

    expect(asHandOverOf(STATE, handedOver)).toBe(handedOver);
    expect(asHandOverOf(STATE, undoHeld)).toBe(undoHeld);
    expect(asHandOverOf(STATE, hold)).toBe(hold);
  });

  it("wraps any other error in ExecutionLeaseLostError with rootExecutionId and cause", () => {
    const cause = new Error("store down");
    const wrapped = asHandOverOf(STATE, cause);

    expect(wrapped).toBeInstanceOf(ExecutionLeaseLostError);
    expect(wrapped).toMatchObject({ rootExecutionId: "root-1", cause });
  });
});

describe("take-end: strict pre-pass checks", () => {
  it("ends immediately with endCancelled(..., isFirstPass, true) and releases when CANCEL_REQUEST_KEY is present", async () => {
    const { parts, findByTenantIdAndRunId } = makeParts({ cancelKey: { reason: "user" } });
    const { lease, release } = makeLease();
    mocks.endCancelled.mockResolvedValueOnce(CANCELLED);

    const out = await endedAtTakeOf(parts, STATE, lease, {
      isBeforePass: true,
      isFirstPass: true,
    });

    expect(out).toBe(CANCELLED);
    expect(findByTenantIdAndRunId).not.toHaveBeenCalled();
    expect(mocks.endCancelled).toHaveBeenCalledExactlyOnceWith(
      parts,
      STATE,
      lease,
      undefined,
      true,
      true,
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("defaults isFirstPass to false when omitted and releases even when endCancelled rejects", async () => {
    const boom = new Error("end failed");
    const { parts } = makeParts({ cancelKey: { reason: "user" } });
    const { lease, release } = makeLease();
    mocks.endCancelled.mockRejectedValueOnce(boom);

    await expect(endedAtTakeOf(parts, STATE, lease, { isBeforePass: true })).rejects.toBe(boom);
    expect(mocks.endCancelled).toHaveBeenCalledExactlyOnceWith(
      parts,
      STATE,
      lease,
      undefined,
      false,
      true,
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("checks turn liveness for row marks: skips foreign thread, finished turn, and missing non-first turn; ends alive turn", async () => {
    const cases = [
      {
        label: "foreign thread",
        turn: { threadId: "other-thread", status: ExecutionRecordStatus.Running },
        isFirstPass: false,
        ends: false,
      },
      {
        label: "finished turn",
        turn: { threadId: "thread-1", status: ExecutionRecordStatus.Answered },
        isFirstPass: false,
        ends: false,
      },
      {
        label: "missing turn on non-first pass",
        turn: undefined,
        isFirstPass: false,
        ends: false,
      },
      {
        label: "missing turn on first pass",
        turn: undefined,
        isFirstPass: true,
        ends: true,
      },
      {
        label: "alive turn on same thread",
        turn: { threadId: "thread-1", status: ExecutionRecordStatus.Paused },
        isFirstPass: false,
        ends: true,
      },
    ];
    for (const c of cases) {
      vi.clearAllMocks();
      const { parts } = makeParts({ markedOf: { isCancelRequested: true }, turn: c.turn });
      const { lease } = makeLease();
      mocks.endCancelled.mockResolvedValueOnce(STOPPED);

      const out = await endedAtTakeOf(parts, STATE, lease, {
        isBeforePass: true,
        isFirstPass: c.isFirstPass,
      });

      if (c.ends) {
        expect(out, c.label).toBe(STOPPED);
        expect(mocks.endCancelled, c.label).toHaveBeenCalledOnce();
      } else {
        expect(out, c.label).toBeUndefined();
        expect(mocks.endCancelled, c.label).not.toHaveBeenCalled();
      }
    }
  });

  it("releases the lease and wraps turn-read errors as ExecutionLeaseLostError", async () => {
    const cause = new Error("turn read failed");
    const { parts } = makeParts({
      markedOf: { isCancelRequested: true },
      findTurnRejects: cause,
    });
    const { lease, release } = makeLease();

    const err = await endedAtTakeOf(parts, STATE, lease, { isBeforePass: true }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ExecutionLeaseLostError);
    expect(err).toMatchObject({ rootExecutionId: "root-1", cause });
    expect(release).toHaveBeenCalledOnce();
  });

  it("returns undefined without calling frozenOutputOf or partsEndedAtTake when no pause, hold, or undos exist", async () => {
    for (const undos of [undefined, [] as const]) {
      vi.clearAllMocks();
      const { parts } = makeParts({ markedOf: { isCancelRequested: false, undos } });
      const { lease, undoMarksOf } = makeLease(["u-1"]);

      const out = await endedAtTakeOf(parts, STATE, lease, { isBeforePass: true });

      expect(out).toBeUndefined();
      expect(mocks.frozenOutputOf).not.toHaveBeenCalled();
      expect(undoMarksOf).not.toHaveBeenCalled();
      expect(mocks.partsEndedAtTake).not.toHaveBeenCalled();
    }
  });

  it("finishes begun parts when row marks report pending undos", async () => {
    const { parts } = makeParts({ markedOf: { isCancelRequested: false, undos: ["u-1"] } });
    const { lease } = makeLease(["u-1"]);
    mocks.partsEndedAtTake.mockResolvedValueOnce(undefined);

    const out = await endedAtTakeOf(parts, STATE, lease, { isBeforePass: true });

    expect(out).toBeUndefined();
    expect(mocks.frozenOutputOf).not.toHaveBeenCalled();
    expect(mocks.partsEndedAtTake).toHaveBeenCalledOnce();
  });
});

describe("take-end: non-pre-pass path and begunPartsEnded", () => {
  it("forwards isFirstPass accurately to endedAtTake and proceeds to begunPartsEnded when not frozen", async () => {
    const { parts } = makeParts();
    const { lease } = makeLease(["u-1"]);
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);
    mocks.partsEndedAtTake.mockResolvedValueOnce(undefined);

    await endedAtTakeOf(parts, STATE, lease, { isFirstPass: true });
    expect(mocks.endedAtTake).toHaveBeenCalledExactlyOnceWith(parts, STATE, lease, true);
    expect(mocks.partsEndedAtTake).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);
    mocks.partsEndedAtTake.mockResolvedValueOnce(undefined);

    await endedAtTakeOf(parts, STATE, lease, { isFirstPass: false });
    expect(mocks.endedAtTake).toHaveBeenCalledExactlyOnceWith(parts, STATE, lease, false);
  });

  it("skips partsEndedAtTake when lease reports no pending undos", async () => {
    const { parts } = makeParts();
    const { lease } = makeLease([]);
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);

    expect(await endedAtTakeOf(parts, STATE, lease, false)).toBeUndefined();
    expect(mocks.partsEndedAtTake).not.toHaveBeenCalled();
  });

  it("calls undoHeld with deps/leases/trees and releases the lease when partsEndedAtTake throws", async () => {
    const { parts, deps, leases, trees } = makeParts();
    const { lease, release } = makeLease(["u-1"]);
    const failure = new Error("parts failed");
    const heldOutput = asFixture<ExecutionOutput>({
      status: ExecutionStatus.Paused,
      isHeld: true,
      holdReason: HoldReason.CheckpointUnreadable,
    });
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);
    mocks.partsEndedAtTake.mockRejectedValueOnce(failure);
    mocks.undoHeld.mockRejectedValueOnce(failure);
    mocks.heldUndoOutputOf.mockResolvedValueOnce(heldOutput);

    const out = await endedAtTakeOf(parts, STATE, lease, false);

    expect(out).toBe(heldOutput);
    expect(mocks.undoHeld).toHaveBeenCalledExactlyOnceWith(
      { deps, leases, trees },
      STATE,
      lease,
      failure,
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("ends without pass using alreadyFailed keys/records, returns output or error, and releases the lease", async () => {
    const cause = new Error("part boom");
    const failed = { error: cause, keys: ["k1"], records: [{ id: "r1" }] };
    const { parts } = makeParts();
    const { lease, signal, release } = makeLease(["u-1"]);
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);
    mocks.partsEndedAtTake.mockResolvedValueOnce(failed);
    mocks.endedWithoutPass.mockResolvedValueOnce({ output: STOPPED, error: cause });

    expect(await endedAtTakeOf(parts, STATE, lease, false)).toBe(STOPPED);
    expect(mocks.endedWithoutPass).toHaveBeenCalledExactlyOnceWith(parts, STATE, {
      cause,
      signal,
      lease,
      alreadyFailed: { keys: ["k1"], records: [{ id: "r1" }] },
    });
    expect(release).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    const secondLease = makeLease(["u-1"]);
    mocks.endedAtTake.mockResolvedValueOnce(undefined);
    mocks.frozenOutputOf.mockResolvedValueOnce(undefined);
    mocks.partsEndedAtTake.mockResolvedValueOnce(failed);
    mocks.endedWithoutPass.mockResolvedValueOnce({ output: undefined, error: cause });

    expect(await endedAtTakeOf(parts, STATE, secondLease.lease, false)).toBe(cause);
    expect(secondLease.release).toHaveBeenCalledOnce();
  });
});
