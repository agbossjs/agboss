/**
 * Unit tests for `claimed-child-run.ts`: `preStartBlockerOf` and `executeClaimed`
 * (barred checks, pre-start blocker parking, `ran === "left"` requeue, and log details).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionPausedError, ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { InterruptKind } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { ChildWorkerParts } from "../../src/app/remote/child-workers.js";
import { executeClaimed, preStartBlockerOf } from "../../src/app/remote/claimed-child-run.js";
import { childParkedKeyOf } from "../../src/flow/runtime/remote/remote-child-parked.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  completedChild: vi.fn(),
  announcePass: vi.fn(),
  watchRunningChild: vi.fn(),
  stopIfRootEnded: vi.fn(),
  requeueIfStillClaimed: vi.fn(),
  unwindingAbove: vi.fn(),
  treeRefusalOf: vi.fn(),
  interruptStrictOf: vi.fn(),
  within: vi.fn(),
  interruptedChildOf: vi.fn(),
  unreadTreeError: vi.fn(),
}));

vi.mock("../../src/app/remote/child-completion.js", () => ({
  completedChild: mocks.completedChild,
}));
vi.mock("../../src/app/remote/child-end-event.js", () => ({
  announcePass: mocks.announcePass,
}));
vi.mock("../../src/app/remote/child-watch.js", () => ({
  watchRunningChild: mocks.watchRunningChild,
  stopIfRootEnded: mocks.stopIfRootEnded,
  isLeftToSweep: () => false,
  RETRY_EVERY: 5000,
  within: mocks.within,
  interruptedChildOf: mocks.interruptedChildOf,
  unreadTreeError: mocks.unreadTreeError,
}));
vi.mock("../../src/app/remote/look-pacing.js", () => ({
  requeueIfStillClaimed: mocks.requeueIfStillClaimed,
}));
vi.mock("../../src/flow/runtime/compensation/unwinding-marks.js", () => ({
  unwindingAbove: mocks.unwindingAbove,
}));
vi.mock("../../src/app/remote/tree-refusal.js", () => ({
  treeRefusalOf: mocks.treeRefusalOf,
}));
vi.mock("../../src/app/interrupt-requests.js", async (orig) => ({
  ...(await orig<typeof import("../../src/app/interrupt-requests.js")>()),
  interruptStrictOf: mocks.interruptStrictOf,
}));

const CLAIMED_AT = new Date("2026-01-01T00:00:00.000Z");
const ROW: QueuedChildExecution = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date(0),
  claimedAt: CLAIMED_AT,
};

function setup(
  overrides: {
    markedOf?: ReturnType<typeof vi.fn>;
    pauseOf?: ReturnType<typeof vi.fn>;
    saveIfAbsentInTree?: ReturnType<typeof vi.fn>;
    stoppedAfterStep?: Error;
  } = {},
) {
  const warn = vi.fn();
  const release = vi.fn(() => Promise.resolve());
  const saveIfAbsentInTree = overrides.saveIfAbsentInTree ?? vi.fn(() => Promise.resolve(true));
  const lease = asFixture<HeldExecutionLease>({
    signal: new AbortController().signal,
    stoppedAfterStep: overrides.stoppedAfterStep,
    beforeEachStep: vi.fn(),
    whenCancelFound: vi.fn(),
    release,
  });
  const interruption = new AbortController();
  const parts = asFixture<ChildWorkerParts>({
    clock: new VirtualClock(),
    queue: {},
    trees: { saveIfAbsentInTree },
    leases: {
      markedOf: overrides.markedOf ?? vi.fn(() => Promise.resolve({ isCancelRequested: false })),
      pauseOf: overrides.pauseOf ?? vi.fn(() => Promise.resolve({})),
    },
    log: { warn },
    interruption: interruption.signal,
    registry: {},
  });
  return { parts, lease, warn, release, saveIfAbsentInTree, interruption };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.treeRefusalOf.mockResolvedValue(undefined);
  mocks.unwindingAbove.mockResolvedValue(undefined);
  mocks.interruptStrictOf.mockResolvedValue(undefined);
  mocks.within.mockImplementation((_c: unknown, read: Promise<unknown>) => read);
  mocks.interruptedChildOf.mockImplementation((req: unknown) =>
    Object.assign(new Error("interrupted"), { req }),
  );
  mocks.unreadTreeError.mockImplementation(() => new Error("unread-tree"));
  mocks.stopIfRootEnded.mockResolvedValue(undefined);
  mocks.watchRunningChild.mockResolvedValue(undefined);
  mocks.requeueIfStillClaimed.mockResolvedValue(undefined);
  mocks.announcePass.mockResolvedValue(undefined);
});

describe("claimed-child-run: preStartBlockerOf", () => {
  const calm = new AbortController().signal;

  it("handles request (escalating to Cancel when marked), marked cancel, marked stop, pause, hold, abort, and timeout", async () => {
    const reqStop = { kind: InterruptKind.Stop, mode: InterruptMode.Immediate };

    mocks.interruptStrictOf.mockResolvedValueOnce(reqStop);
    const sEscalated = setup({
      markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: true })),
    });
    const escalated = await preStartBlockerOf(sEscalated.parts, ROW, calm);
    expect(escalated).toMatchObject({ req: { ...reqStop, kind: InterruptKind.Cancel } });
    expect(mocks.interruptStrictOf).toHaveBeenLastCalledWith(sEscalated.parts.trees, {
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(sEscalated.parts.leases.markedOf).toHaveBeenLastCalledWith({
      tenantId: "acme",
      rootExecutionId: "root-1",
    });
    expect(sEscalated.parts.leases.pauseOf).toHaveBeenLastCalledWith({
      tenantId: "acme",
      rootExecutionId: "root-1",
    });

    mocks.interruptStrictOf.mockResolvedValueOnce(reqStop);
    const keptStop = await preStartBlockerOf(setup().parts, ROW, calm);
    expect(keptStop).toMatchObject({ req: reqStop });

    const cancelled = await preStartBlockerOf(
      setup({ markedOf: vi.fn(() => Promise.resolve({ isCancelRequested: true })) }).parts,
      ROW,
      calm,
    );
    expect(cancelled).toMatchObject({ req: undefined });

    const stopped = await preStartBlockerOf(
      setup({
        markedOf: vi.fn(() =>
          Promise.resolve({ isCancelRequested: false, stop: { mode: InterruptMode.AfterStep } }),
        ),
      }).parts,
      ROW,
      calm,
    );
    expect(stopped).toMatchObject({
      req: { kind: InterruptKind.Stop, mode: InterruptMode.AfterStep },
    });

    const paused = await preStartBlockerOf(
      setup({ pauseOf: vi.fn(() => Promise.resolve({ pause: { mode: "after-step" } })) }).parts,
      ROW,
      calm,
    );
    expect(paused).toBeInstanceOf(ExecutionPausedError);
    expect(paused?.message).toBe("the child's tree was paused");

    const held = await preStartBlockerOf(
      setup({ pauseOf: vi.fn(() => Promise.resolve({ hold: { reason: "x" } })) }).parts,
      ROW,
      calm,
    );
    expect(held).toBeInstanceOf(ExecutionPausedError);

    expect(
      await preStartBlockerOf(
        setup({ pauseOf: vi.fn(() => Promise.resolve({ pause: { mode: "after-step" } })) }).parts,
        ROW,
        AbortSignal.abort(),
      ),
    ).toBeUndefined();

    mocks.within.mockResolvedValueOnce(undefined);
    await expect(preStartBlockerOf(setup().parts, ROW, calm)).rejects.toThrow("unread-tree");
  });
});

describe("claimed-child-run: isBarred and ranUnderLease", () => {
  it("logs warning with ids when refusal is unread or unwindingAbove throws", async () => {
    const s1 = setup();
    mocks.treeRefusalOf.mockResolvedValueOnce({
      isUnread: true,
      error: new Error("r", { cause: new Error("db down") }),
    });
    expect(await executeClaimed(s1.parts, ROW, s1.lease)).toBe(false);
    expect(s1.warn).toHaveBeenCalledExactlyOnceWith(
      "child-queue.failed",
      expect.stringContaining("child-1"),
      { executionId: "child-1", tenantId: "acme" },
    );
    expect(s1.release).toHaveBeenCalledTimes(1);

    const s2 = setup();
    mocks.unwindingAbove.mockRejectedValueOnce(new Error("unwind read down"));
    expect(await executeClaimed(s2.parts, ROW, s2.lease)).toBe(false);
    expect(mocks.unwindingAbove).toHaveBeenCalledWith(
      s2.parts.trees,
      { tenantId: "acme", rootExecutionId: "root-1" },
      "child-1",
    );
    expect(s2.warn).toHaveBeenCalledExactlyOnceWith(
      "child-queue.failed",
      expect.stringContaining("unwind read down"),
      { executionId: "child-1", tenantId: "acme" },
    );
  });

  it("parks with childParkedKeyOf = true when pre-start blocker is a pause or stop", async () => {
    const s = setup({ pauseOf: vi.fn(() => Promise.resolve({ pause: { mode: "after-step" } })) });
    expect(await executeClaimed(s.parts, ROW, s.lease)).toBe(true);
    expect(s.saveIfAbsentInTree).toHaveBeenCalledExactlyOnceWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      childParkedKeyOf("child-1", CLAIMED_AT),
      true,
    );
    expect(mocks.completedChild).not.toHaveBeenCalled();

    const sStop = setup({
      markedOf: vi.fn(() =>
        Promise.resolve({ isCancelRequested: false, stop: { mode: InterruptMode.Immediate } }),
      ),
    });
    mocks.interruptedChildOf.mockReturnValueOnce(new ExecutionStoppedError({ message: "stop" }));
    await executeClaimed(sStop.parts, ROW, sStop.lease);
    expect(sStop.saveIfAbsentInTree).toHaveBeenCalledTimes(1);
  });

  it("does not park without claimedAt or without pause/stop, parks on lease.stoppedAfterStep, and requeues when ran === 'left'", async () => {
    const noClaimed = setup({
      pauseOf: vi.fn(() => Promise.resolve({ pause: { mode: "after-step" } })),
    });
    await executeClaimed(noClaimed.parts, { ...ROW, claimedAt: undefined }, noClaimed.lease);
    expect(noClaimed.saveIfAbsentInTree).not.toHaveBeenCalled();

    const withStoppedAfterStep = setup({
      stoppedAfterStep: new ExecutionPausedError({ message: "after-step" }),
    });
    mocks.completedChild.mockResolvedValueOnce(undefined);
    await executeClaimed(withStoppedAfterStep.parts, ROW, withStoppedAfterStep.lease);
    expect(withStoppedAfterStep.saveIfAbsentInTree).toHaveBeenCalledTimes(1);

    const ordinary = setup();
    mocks.completedChild.mockResolvedValueOnce(undefined);
    await executeClaimed(ordinary.parts, ROW, ordinary.lease);
    expect(ordinary.saveIfAbsentInTree).not.toHaveBeenCalled();

    const left = setup();
    mocks.completedChild.mockResolvedValueOnce("left");
    await executeClaimed(left.parts, ROW, left.lease);
    expect(mocks.requeueIfStillClaimed).toHaveBeenCalledTimes(1);

    mocks.requeueIfStillClaimed.mockClear();
    const notLeft = setup();
    mocks.completedChild.mockResolvedValueOnce({
      pass: { end: { status: ExecutionRecordStatus.Answered } },
      done: true,
    });
    await executeClaimed(notLeft.parts, ROW, notLeft.lease);
    expect(mocks.requeueIfStillClaimed).not.toHaveBeenCalled();
  });

  it("wires interruption into executionSignal and skips pre-start reads when stopIfRootEnded aborts", async () => {
    const sAbort = setup();
    mocks.stopIfRootEnded.mockImplementationOnce(
      (_parts: unknown, _row: unknown, treeStop: AbortController) => {
        treeStop.abort(new Error("root ended"));
        return Promise.resolve();
      },
    );
    await executeClaimed(sAbort.parts, ROW, sAbort.lease);
    expect(mocks.interruptStrictOf).not.toHaveBeenCalled();
    expect(mocks.completedChild).not.toHaveBeenCalled();

    const sSignal = setup();
    let seenExecutionSignal: AbortSignal | undefined;
    mocks.completedChild.mockImplementationOnce(
      (
        _parts: unknown,
        _row: unknown,
        _lease: unknown,
        _signal: AbortSignal,
        executionSignal: AbortSignal,
      ) => {
        seenExecutionSignal = executionSignal;
        sSignal.interruption.abort(new Error("shutdown"));
        return Promise.resolve(undefined);
      },
    );
    await executeClaimed(sSignal.parts, ROW, sSignal.lease);
    expect(seenExecutionSignal?.aborted).toBe(true);
  });
});
