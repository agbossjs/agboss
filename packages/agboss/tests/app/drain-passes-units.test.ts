/**
 * #1065 (shard `fence-tree`) — the passes of a drain (`drain-passes.ts`), on its own against its collaborators: a pass
 * a cancel or a stop ended takes no answer, the answers a pass took are marked taken and kept as passed, a rest is ended
 * by a cancel, by the mark a cancel or a stop left meanwhile or by a fenced holder's deferred end, else parked, the
 * due pauses' expiry chains the next pass, and a checkpoint no key opens holds the tree instead of ending it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ResumeReason } from "../../src/core/observability.js";
import { passesOf } from "../../src/app/drain-passes.js";
import { deferredOutput } from "../../src/app/deferred-end.js";
import { ExecutionStatus } from "../../src/app/types.js";

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  observedPass: vi.fn(),
  markTaken: vi.fn(),
  restedLeft: vi.fn(),
  restedPassOf: vi.fn(),
  parkedAtRest: vi.fn(),
  endedAtTakeOf: vi.fn(),
  markedInterruptOf: vi.fn(),
  assertRestoredValuesFitOf: vi.fn(),
  raisedHold: vi.fn(),
  heldOutputOf: vi.fn(),
  holdReasonOf: vi.fn(),
  executionEventAt: vi.fn(),
  announcedRest: vi.fn(),
  endIfCancelledAtRest: vi.fn(),
  endedAnew: vi.fn(),
  endedDeferredAtRest: vi.fn(),
  isUndoHeld: vi.fn(),
  heldUndoOutputOf: vi.fn(),
}));
vi.mock("../../src/app/observed-pass.js", () => ({ observedPass: mocks.observedPass }));
vi.mock("../../src/app/tree-resume.js", () => ({
  markTaken: mocks.markTaken,
}));
vi.mock("../../src/app/recovery-pass.js", () => ({ restedLeft: mocks.restedLeft }));
vi.mock("../../src/app/tree-expiry.js", () => ({ restedPassOf: mocks.restedPassOf }));
vi.mock("../../src/app/parked-output.js", () => ({
  parkedAtRest: mocks.parkedAtRest,
}));
vi.mock("../../src/app/take-end.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/take-end.js")>()),
  endedAtTakeOf: mocks.endedAtTakeOf,
}));
vi.mock("../../src/app/interrupt-requests.js", () => ({
  markedInterruptOf: mocks.markedInterruptOf,
}));
vi.mock("../../src/app/restored-check.js", () => ({
  assertRestoredValuesFitOf: mocks.assertRestoredValuesFitOf,
}));
vi.mock("../../src/app/framework-hold.js", () => ({
  raisedHold: mocks.raisedHold,
  heldOutputOf: mocks.heldOutputOf,
}));
vi.mock("../../src/app/hold-reason.js", () => ({ holdReasonOf: mocks.holdReasonOf }));
vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: mocks.executionEventAt,
  announcedRest: mocks.announcedRest,
}));
vi.mock("../../src/app/cancel-requests.js", () => ({
  endIfCancelledAtRest: mocks.endIfCancelledAtRest,
  endedAnew: mocks.endedAnew,
}));
vi.mock("../../src/app/deferred-rest.js", () => ({
  endedDeferredAtRest: mocks.endedDeferredAtRest,
}));
vi.mock("../../src/app/held-undo.js", () => ({
  isUndoHeld: mocks.isUndoHeld,
  heldUndoOutputOf: mocks.heldUndoOutputOf,
}));

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };
const LEASE = { token: "lease-1", assertHeld: vi.fn() };
const HELD = { lease: LEASE, watch: "watch", undo: "undo" };
const CALL = { call: "call" };
const onExecutionPause = vi.fn(() => Promise.resolve());
const parts = {
  deps: { observer: { onExecutionPause }, name: "deps" },
  leases: { name: "leases" },
  live: { cancelReasonOf: () => undefined },
} as never;
const announce = vi.fn(() => Promise.resolve());
const steps = { announce };

const finished = { status: ExecutionStatus.Finished, name: "finished" };
const paused = { status: ExecutionStatus.Paused, isExternallyPaused: false, name: "paused" };
const frozen = { status: ExecutionStatus.Paused, isExternallyPaused: true, name: "frozen" };
const first = (resume?: unknown) => ({ pass: "pass-1", resume }) as never;
const resumeOf = (...pauseIds: string[]) => ({ pauseIds, name: pauseIds.join(",") }) as never;

const drained = (firstPass = first(), held: unknown = HELD) =>
  passesOf(
    parts,
    steps,
    { state: STATE, call: CALL as never },
    {
      held: held as never,
      first: firstPass,
    },
  );

beforeEach(() => {
  vi.resetAllMocks();
  mocks.calls.length = 0;
  mocks.assertRestoredValuesFitOf.mockResolvedValue(undefined);
  mocks.observedPass.mockResolvedValue(finished);
  mocks.markTaken.mockResolvedValue({ isUnmoved: false, hasWorkBelow: false });
  mocks.restedLeft.mockResolvedValue(undefined);
  mocks.restedPassOf.mockResolvedValue(undefined);
  mocks.parkedAtRest.mockResolvedValue(undefined);
  mocks.endedAtTakeOf.mockResolvedValue(undefined);
  LEASE.assertHeld.mockImplementation(() => undefined);
  mocks.markedInterruptOf.mockResolvedValue(undefined);
  mocks.holdReasonOf.mockReturnValue(undefined);
  mocks.executionEventAt.mockReturnValue({ event: "at" });
  mocks.announcedRest.mockResolvedValue(undefined);
  mocks.endIfCancelledAtRest.mockResolvedValue(undefined);
  mocks.endedAnew.mockResolvedValue(undefined);
  mocks.endedDeferredAtRest.mockResolvedValue(undefined);
  mocks.raisedHold.mockResolvedValue({ reason: "raised-reason" });
  mocks.heldOutputOf.mockResolvedValue({ status: ExecutionStatus.Paused, name: "held-output" });
  mocks.isUndoHeld.mockReturnValue(false);
  mocks.heldUndoOutputOf.mockResolvedValue({ status: ExecutionStatus.Paused, name: "undo-held" });
  onExecutionPause.mockResolvedValue(undefined);
});

describe("#1065: a pass and the answers it took", () => {
  it("checks the restored values once, before the first pass, and runs the pass it was given", async () => {
    mocks.assertRestoredValuesFitOf.mockImplementation(() => {
      mocks.calls.push("check");
      return Promise.resolve();
    });
    mocks.observedPass.mockImplementation(() => {
      mocks.calls.push("pass");
      return Promise.resolve(finished);
    });

    const output = await drained();

    expect(output).toBe(finished);
    expect(mocks.calls).toEqual(["check", "pass"]);
  });

  it("runs endedAtTakeOf strictly before each pass, asserts the lease before announcing a pause, and skips observedPass and markTaken", async () => {
    mocks.endedAtTakeOf.mockImplementation(() => {
      mocks.calls.push("take-check");
      return Promise.resolve(frozen);
    });
    LEASE.assertHeld.mockImplementation(() => {
      mocks.calls.push("assertHeld");
    });
    mocks.announcedRest.mockImplementation(() => {
      mocks.calls.push("announce");
      return Promise.resolve();
    });

    const output = await drained(first(resumeOf("p-1")));

    expect(output).toBe(frozen);
    expect(mocks.calls).toEqual(["take-check", "assertHeld", "announce"]);
    expect(mocks.observedPass).not.toHaveBeenCalled();
    expect(mocks.markTaken).not.toHaveBeenCalled();
    expect(mocks.endedAtTakeOf).toHaveBeenCalledExactlyOnceWith(parts, STATE, LEASE, {
      isBeforePass: true,
      isFirstPass: undefined,
      parkFirst: undefined,
    });
    expect(mocks.assertRestoredValuesFitOf).toHaveBeenCalledExactlyOnceWith(
      (parts as { deps: unknown }).deps,
      STATE,
    );
  });

  it("throws without announcing when the lease is lost after endedAtTakeOf returns a pause", async () => {
    mocks.endedAtTakeOf.mockResolvedValue(frozen);
    LEASE.assertHeld.mockImplementation(() => {
      throw new Error("lease lost");
    });

    await expect(drained(first(resumeOf("p-1")))).rejects.toThrow("lease lost");
    expect(mocks.announcedRest).not.toHaveBeenCalled();
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("throws when endedAtTakeOf returns an Error or rejects", async () => {
    mocks.endedAtTakeOf.mockResolvedValueOnce(new Error("take end failed"));
    await expect(drained()).rejects.toThrow("take end failed");
    expect(mocks.observedPass).not.toHaveBeenCalled();

    mocks.endedAtTakeOf.mockRejectedValueOnce(new Error("store down"));
    await expect(drained()).rejects.toThrow("store down");
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it.each([ExecutionStatus.Cancelled, ExecutionStatus.Stopped])(
    "a pass that ended %s is returned at once: it took no answer and rests nowhere",
    async (status) => {
      const ended = { status };
      mocks.observedPass.mockResolvedValue(ended);

      const output = await drained(first(resumeOf("p-1")));

      expect(output).toBe(ended);
      expect(mocks.markTaken).not.toHaveBeenCalled();
      expect(mocks.endIfCancelledAtRest).not.toHaveBeenCalled();
      expect(mocks.restedPassOf).not.toHaveBeenCalled();
    },
  );

  it("marks the answers a pass took, and only a pass that took some", async () => {
    const resume = resumeOf("p-1", "p-2");

    await drained(first(resume));

    expect(mocks.markTaken).toHaveBeenCalledExactlyOnceWith(
      (parts as { deps: unknown }).deps,
      resume,
      false,
    );
    mocks.markTaken.mockClear();

    await drained(first(undefined));

    expect(mocks.markTaken).not.toHaveBeenCalled();
    expect(mocks.restedLeft).toHaveBeenLastCalledWith(parts, STATE, finished, false);
  });

  it("a pass with no resume reports hasWorkBelow as false when it rests", async () => {
    mocks.observedPass.mockResolvedValue(paused);

    await drained(first(undefined));

    expect(mocks.restedLeft).toHaveBeenCalledExactlyOnceWith(parts, STATE, paused, false);
  });

  it("a non-paused result returned by endedAtTakeOf is returned without announcing a rest", async () => {
    const cancelled = { status: ExecutionStatus.Cancelled, name: "cancelled-at-take" };
    mocks.endedAtTakeOf.mockResolvedValue(cancelled);

    expect(await drained(first(resumeOf("p-1")))).toBe(cancelled);
    expect(mocks.announcedRest).not.toHaveBeenCalled();
    expect(mocks.observedPass).not.toHaveBeenCalled();
  });

  it("an unmoved answer holds only on a normal business rest, never on finished, frozen, or held outputs", async () => {
    mocks.markTaken.mockResolvedValue({ isUnmoved: true, hasWorkBelow: false });
    for (const outcome of [finished, frozen, { ...paused, isHeld: true }]) {
      mocks.raisedHold.mockClear();
      mocks.observedPass.mockResolvedValue(outcome);
      await drained(first(resumeOf("p-1")));
      expect(mocks.raisedHold).not.toHaveBeenCalled();
    }
  });

  it("#1614: a drain that rests above a child still at work tells it once; one with nothing below says so", async () => {
    mocks.observedPass.mockResolvedValue(paused);
    mocks.markTaken.mockResolvedValueOnce({ isUnmoved: false, hasWorkBelow: true });
    mocks.restedPassOf.mockResolvedValueOnce({
      reason: ResumeReason.Answered,
      planned: { pass: "pass-2", resume: resumeOf("p-3") },
    });

    await drained(first(resumeOf("p-1", "p-2")));
    expect(mocks.restedLeft).toHaveBeenCalledExactlyOnceWith(parts, STATE, paused, true);

    mocks.restedLeft.mockClear();
    await drained(first(resumeOf("p-1")));
    expect(mocks.restedLeft).toHaveBeenCalledExactlyOnceWith(parts, STATE, paused, false);
  });

  it.each([
    ["rests", paused, true],
    ["is frozen from outside", frozen, true],
    ["is held", { ...paused, isHeld: true }, true],
  ])(
    "a pass that %s checks the checkpoint before marking answers taken",
    async (_what, result, checksWaiting) => {
      const resume = resumeOf("p-1");
      mocks.observedPass.mockResolvedValue(result);

      await drained(first(resume));

      expect(mocks.markTaken).toHaveBeenCalledExactlyOnceWith(
        (parts as { deps: unknown }).deps,
        resume,
        checksWaiting,
      );
    },
  );

  it("a pass that moved none of its answers is not repeated: the tree is held, told once and parked", async () => {
    const held = { status: ExecutionStatus.Paused, name: "held-output" };
    mocks.observedPass.mockResolvedValue(paused);
    mocks.markTaken.mockResolvedValue({ isUnmoved: true, hasWorkBelow: false });

    const output = await drained(first(resumeOf("p-1")));

    expect(output).toEqual(held);
    expect(mocks.observedPass).toHaveBeenCalledOnce();
    expect(mocks.raisedHold).toHaveBeenCalledExactlyOnceWith(
      parts,
      STATE,
      "answer-not-taken",
      undefined,
    );
    expect(onExecutionPause).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ isHeld: true, holdReason: "raised-reason" }),
    );
  });

  it("another answer recorded meanwhile is taken first, and a cancel at rest ends the tree: neither is held", async () => {
    mocks.observedPass.mockResolvedValueOnce(paused).mockResolvedValueOnce(finished);
    mocks.markTaken
      .mockResolvedValueOnce({ isUnmoved: true, hasWorkBelow: false })
      .mockResolvedValueOnce({ isUnmoved: false, hasWorkBelow: false });
    mocks.restedPassOf.mockResolvedValueOnce({
      reason: ResumeReason.Answered,
      planned: { pass: "pass-2", resume: resumeOf("p-2") },
    });
    expect(await drained(first(resumeOf("p-1")))).toBe(finished);

    const cancelled = { status: ExecutionStatus.Cancelled, name: "cancelled-at-rest" };
    mocks.observedPass.mockResolvedValue(paused);
    mocks.markTaken.mockResolvedValue({ isUnmoved: true, hasWorkBelow: false });
    mocks.endIfCancelledAtRest.mockResolvedValue(cancelled);
    expect(await drained(first(resumeOf("p-1")))).toBe(cancelled);

    expect(mocks.raisedHold).not.toHaveBeenCalled();
  });

  it("a rest a cancel ended is that cancel's output: nothing is parked or expired after it", async () => {
    const cancelled = { status: ExecutionStatus.Cancelled, name: "cancelled-at-rest" };
    mocks.observedPass.mockResolvedValue(paused);
    mocks.endIfCancelledAtRest.mockResolvedValue(cancelled);

    const output = await drained();

    expect(output).toBe(cancelled);
    expect(mocks.endIfCancelledAtRest).toHaveBeenCalledExactlyOnceWith(parts, STATE, {
      result: paused,
      ...HELD,
    });
    expect(mocks.restedPassOf).not.toHaveBeenCalled();
    expect(mocks.parkedAtRest).not.toHaveBeenCalled();
  });
});

describe("#1065: the pauses' expiry chains the next pass", () => {
  it("a rest with a due pause continues with the pass the expiry planned, announced, and returns the last one", async () => {
    const second = { status: ExecutionStatus.Paused, isExternallyPaused: false, name: "second" };
    const resume2 = resumeOf("p-9");
    mocks.observedPass.mockResolvedValueOnce(paused).mockResolvedValueOnce(second);
    mocks.observedPass.mockResolvedValueOnce(finished);
    const seen: { passed: string[]; tried: string[] }[] = [];
    mocks.restedPassOf
      .mockImplementationOnce((_p: unknown, _s: unknown, _c: unknown, track: never) => {
        const { passed, tried } = track as { passed: Set<string>; tried: Set<string> };
        seen.push({ passed: [...passed], tried: [...tried] });
        return Promise.resolve({
          reason: ResumeReason.Expired,
          planned: { pass: "pass-2", resume: resume2 },
        });
      })
      .mockImplementationOnce((_p: unknown, _s: unknown, _c: unknown, track: never) => {
        const { passed, tried } = track as { passed: Set<string>; tried: Set<string> };
        seen.push({ passed: [...passed], tried: [...tried] });
        return Promise.resolve({
          reason: ResumeReason.Expired,
          planned: { pass: "pass-3", resume: undefined },
        });
      });

    const output = await drained(first(resumeOf("p-1", "p-2")));

    expect(output).toBe(finished);
    expect(mocks.observedPass.mock.calls.map((call: unknown[]) => call[4])).toEqual([
      "pass-1",
      "pass-2",
      "pass-3",
    ]);
    // the answers each pass took are kept as passed for the expiry that follows it
    expect(seen).toEqual([
      { passed: ["p-1", "p-2"], tried: [] },
      { passed: ["p-1", "p-2", "p-9"], tried: [] },
    ]);
    expect(mocks.restedPassOf.mock.calls[0]).toEqual([parts, STATE, CALL, expect.anything()]);
    expect(announce.mock.calls).toEqual([
      [ResumeReason.Expired, resume2, STATE],
      [ResumeReason.Expired, undefined, STATE],
    ]);
    expect(mocks.markTaken).toHaveBeenCalledTimes(2);
  });

  it("a rest nothing is due at is the drain's result, announced as nothing", async () => {
    mocks.observedPass.mockResolvedValue(paused);

    const output = await drained();

    expect(output).toBe(paused);
    expect(mocks.restedPassOf).toHaveBeenCalledOnce();
    expect(announce).not.toHaveBeenCalled();
  });

  it("a pass that finished looks for no due pause", async () => {
    await drained();

    expect(mocks.restedPassOf).not.toHaveBeenCalled();
  });
});

describe("#1065: the rest a cancel or a stop met meanwhile (#1341c)", () => {
  it("a tree frozen from outside whose lease row carries a mark is ended anew, on the lease held", async () => {
    const ended = { status: ExecutionStatus.Cancelled, name: "ended-anew" };
    mocks.observedPass.mockResolvedValue(frozen);
    mocks.markedInterruptOf.mockResolvedValue({ kind: "cancel" });
    mocks.endedAnew.mockResolvedValue(ended);

    const output = await drained();

    expect(output).toBe(ended);
    expect(mocks.markedInterruptOf).toHaveBeenCalledExactlyOnceWith(
      (parts as { leases: unknown }).leases,
      {
        tenantId: "acme",
        rootExecutionId: "root-1",
      },
    );
    expect(mocks.endedAnew).toHaveBeenCalledExactlyOnceWith(parts, STATE, LEASE);
    expect(mocks.parkedAtRest).not.toHaveBeenCalled();
  });

  it("the error such an end fails with is thrown, not returned", async () => {
    const failure = new Error("the undo failed");
    mocks.observedPass.mockResolvedValue(frozen);
    mocks.markedInterruptOf.mockResolvedValue({ kind: "stop" });
    mocks.endedAnew.mockResolvedValue(failure);

    await expect(drained()).rejects.toBe(failure);
  });

  it("fills in the local cancel reason only when endedAnew returned Cancelled without a reason and localReason is set", async () => {
    const localParts = {
      deps: { observer: { onExecutionPause }, name: "deps" },
      leases: { name: "leases" },
      live: { cancelReasonOf: () => "user-abort" },
    };
    mocks.observedPass.mockResolvedValue(frozen);
    mocks.markedInterruptOf.mockResolvedValue({ kind: "cancel" });

    mocks.endedAnew.mockResolvedValueOnce({ status: ExecutionStatus.Cancelled });
    const filled = await passesOf(
      localParts as never,
      steps,
      { state: STATE, call: CALL as never },
      { held: HELD as never, first: first() },
    );
    expect(filled).toEqual({ status: ExecutionStatus.Cancelled, reason: "user-abort" });

    const withReason = { status: ExecutionStatus.Cancelled, reason: "store-reason" };
    mocks.endedAnew.mockResolvedValueOnce(withReason);
    const kept = await passesOf(
      localParts as never,
      steps,
      { state: STATE, call: CALL as never },
      { held: HELD as never, first: first() },
    );
    expect(kept).toBe(withReason);

    const stopped = { status: ExecutionStatus.Stopped };
    mocks.endedAnew.mockResolvedValueOnce(stopped);
    const notCancelled = await passesOf(
      localParts as never,
      steps,
      { state: STATE, call: CALL as never },
      { held: HELD as never, first: first() },
    );
    expect(notCancelled).toBe(stopped);
  });

  it("returns heldUndoOutputOf when the pass loop throws an undo-held error", async () => {
    const undoHeld = new Error("undo held");
    const heldOutput = { status: ExecutionStatus.Paused, name: "undo-held-out" };
    mocks.observedPass.mockRejectedValue(undoHeld);
    mocks.isUndoHeld.mockImplementation((err: unknown) => err === undoHeld);
    mocks.heldUndoOutputOf.mockResolvedValue(heldOutput);

    expect(await drained()).toBe(heldOutput);
    expect(mocks.heldUndoOutputOf).toHaveBeenCalledExactlyOnceWith(parts, STATE, undoHeld);
    expect(mocks.raisedHold).not.toHaveBeenCalled();
  });

  it("without a mark a frozen tree is parked, not ended", async () => {
    const parked = { status: ExecutionStatus.Paused, name: "parked" };
    mocks.observedPass.mockResolvedValue(frozen);
    mocks.parkedAtRest.mockResolvedValue(parked);

    const output = await drained();

    expect(output).toBe(parked);
    expect(mocks.markedInterruptOf).toHaveBeenCalledOnce();
    expect(mocks.endedAnew).not.toHaveBeenCalled();
  });

  it("a mark ends only a tree frozen from outside: a pause of its own is parked as it is", async () => {
    mocks.observedPass.mockResolvedValue(paused);
    mocks.markedInterruptOf.mockResolvedValue({ kind: "cancel" });

    const output = await drained();

    expect(output).toBe(paused);
    expect(mocks.endedAnew).not.toHaveBeenCalled();
  });

  it("a mark ends only a rest: a pass that finished is not ended anew", async () => {
    mocks.observedPass.mockResolvedValue({ ...finished, isExternallyPaused: true });
    mocks.markedInterruptOf.mockResolvedValue({ kind: "cancel" });

    const output = await drained();

    expect(output).toMatchObject({ name: "finished" });
    expect(mocks.endedAnew).not.toHaveBeenCalled();
  });
});

describe("#1065: a rest no request ended (#1341c, #1694)", () => {
  it("parks a paused rest on the lease held, and returns what it parked", async () => {
    const parked = { status: ExecutionStatus.Paused, name: "parked" };
    mocks.observedPass.mockResolvedValue(paused);
    mocks.parkedAtRest.mockResolvedValue(parked);

    const output = await drained();

    expect(output).toBe(parked);
    expect(mocks.parkedAtRest).toHaveBeenCalledExactlyOnceWith(parts, STATE, paused, LEASE);
    // nothing deferred: nothing is announced as the rest it was
    expect(mocks.announcedRest).not.toHaveBeenCalled();
    expect(mocks.endedDeferredAtRest).not.toHaveBeenCalled();
  });

  it("parks nothing for a pass that did not pause", async () => {
    await drained();

    expect(mocks.parkedAtRest).not.toHaveBeenCalled();
  });

  it("a fenced holder's deferred end is ended on a lease above the fence and returned, never parked", async () => {
    const cause = new Error("the run failed");
    const deferred = deferredOutput({ ...paused }, cause);
    const ended = { status: ExecutionStatus.Finished, name: "ended-deferred" };
    mocks.observedPass.mockResolvedValue(deferred);
    mocks.endedDeferredAtRest.mockResolvedValue(ended);

    const output = await drained();

    expect(output).toBe(ended);
    expect(mocks.endedDeferredAtRest).toHaveBeenCalledExactlyOnceWith(parts, STATE, HELD, cause);
    expect(mocks.parkedAtRest).not.toHaveBeenCalled();
    expect(mocks.announcedRest).not.toHaveBeenCalled();
  });

  it("a deferred end the tree is not ended with is parked, and told now as the rest it really is", async () => {
    const cause = new Error("the run failed");
    const deferred = deferredOutput({ ...paused }, cause);
    const parked = { status: ExecutionStatus.Paused, name: "parked-held" };
    mocks.observedPass.mockResolvedValue(deferred);
    mocks.parkedAtRest.mockResolvedValue(parked);

    const output = await drained();

    expect(output).toBe(parked);
    expect(mocks.parkedAtRest).toHaveBeenCalledExactlyOnceWith(parts, STATE, deferred, LEASE);
    expect(mocks.executionEventAt).toHaveBeenCalledExactlyOnceWith(
      STATE,
      (parts as { deps: unknown }).deps,
    );
    expect(mocks.announcedRest).toHaveBeenCalledExactlyOnceWith(
      (parts as { deps: { observer: unknown } }).deps.observer,
      { event: "at" },
      parked,
    );
  });

  it("a deferred end that parks nothing is announced as nothing", async () => {
    mocks.observedPass.mockResolvedValue(deferredOutput({ ...paused }, new Error("failed")));
    mocks.parkedAtRest.mockResolvedValue(undefined);

    await drained();

    expect(mocks.announcedRest).not.toHaveBeenCalled();
  });

  it("a deferred end of a pass that did not pause parks nothing and announces nothing", async () => {
    mocks.observedPass.mockResolvedValue(deferredOutput({ ...finished }, new Error("failed")));

    await drained();

    expect(mocks.endedDeferredAtRest).toHaveBeenCalledOnce();
    expect(mocks.parkedAtRest).not.toHaveBeenCalled();
    expect(mocks.announcedRest).not.toHaveBeenCalled();
  });
});

describe("#1458: a checkpoint no key opens holds the tree", () => {
  const unreadable = new Error("no key opens the checkpoint");

  const holding = () => {
    mocks.holdReasonOf.mockImplementation((error: unknown) =>
      error === unreadable ? "unreadable" : undefined,
    );
  };

  it.each([
    ["the restored values", () => mocks.assertRestoredValuesFitOf.mockRejectedValue(unreadable)],
    ["a pass", () => mocks.observedPass.mockRejectedValue(unreadable)],
    [
      "the expiry at a rest",
      () => {
        mocks.observedPass.mockResolvedValue(paused);
        // the rest itself parks nothing: the expiry that follows it is what fails
        mocks.parkedAtRest.mockResolvedValueOnce(undefined);
        mocks.restedPassOf.mockRejectedValue(unreadable);
      },
    ],
  ])("raised by %s: the hold is raised, told and parked", async (_name, raise) => {
    holding();
    raise();
    const parked = { status: ExecutionStatus.Paused, name: "parked-hold" };
    mocks.parkedAtRest.mockResolvedValue(parked);
    mocks.raisedHold.mockResolvedValue({ reason: "raised-reason" });

    const output = await drained();

    expect(output).toBe(parked);
    expect(mocks.holdReasonOf).toHaveBeenCalledWith(unreadable);
    expect(mocks.raisedHold).toHaveBeenCalledExactlyOnceWith(
      parts,
      STATE,
      "unreadable",
      unreadable,
    );
    expect(mocks.heldOutputOf).toHaveBeenCalledExactlyOnceWith(
      (parts as { deps: unknown }).deps,
      STATE,
      { reason: "raised-reason" },
    );
    expect(onExecutionPause).toHaveBeenCalledExactlyOnceWith({
      event: "at",
      pending: [],
      isExternallyPaused: false,
      isHeld: true,
      holdReason: "raised-reason",
    });
    expect(mocks.parkedAtRest).toHaveBeenLastCalledWith(
      parts,
      STATE,
      { status: ExecutionStatus.Paused, name: "held-output" },
      LEASE,
    );
  });

  it("the held output is the result when nothing parks it", async () => {
    holding();
    mocks.assertRestoredValuesFitOf.mockRejectedValue(unreadable);
    mocks.parkedAtRest.mockResolvedValue(undefined);

    const output = await drained();

    expect(output).toEqual({ status: ExecutionStatus.Paused, name: "held-output" });
  });

  it("the hold is raised and told in that order, before it parks", async () => {
    holding();
    mocks.assertRestoredValuesFitOf.mockRejectedValue(unreadable);
    mocks.raisedHold.mockImplementation(() => {
      mocks.calls.push("raised");
      return Promise.resolve({ reason: "r" });
    });
    onExecutionPause.mockImplementation(() => {
      mocks.calls.push("told");
      return Promise.resolve();
    });
    mocks.parkedAtRest.mockImplementation(() => {
      mocks.calls.push("parked");
      return Promise.resolve(undefined);
    });

    await drained();

    expect(mocks.calls).toEqual(["raised", "told", "parked"]);
  });

  it("an error that is no reason to hold is thrown unchanged", async () => {
    const failure = new Error("an ordinary failure");
    mocks.observedPass.mockRejectedValue(failure);

    await expect(drained()).rejects.toBe(failure);
    expect(mocks.holdReasonOf).toHaveBeenCalledWith(failure);
    expect(mocks.raisedHold).not.toHaveBeenCalled();
    expect(onExecutionPause).not.toHaveBeenCalled();
  });
});
