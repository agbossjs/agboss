/**
 * #1366 (shard `fence-checkpoint`): one pass of a tree is observed and settled while its lease is held — its
 * signals are the lease's, the cancel's and the instance's, its outcome is announced only while the lease is
 * still held (a holder that froze past its lease stops at its own fence, a hand-over, announcing nothing).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { observedPass } from "../../src/app/observed-pass.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionPausedError } from "../../src/app/lease-stopped.js";
import { deferredEndOf, deferredPause } from "../../src/app/deferred-end.js";
import { HeldStepError } from "../../src/flow/runtime/hold-errors.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";

const mocks = vi.hoisted(() => ({
  observeLeg: vi.fn(),
  executionEventAt: vi.fn(),
  unwindingDeps: vi.fn(),
  leasedDeps: vi.fn(),
  runResultOf: vi.fn(),
  maskedRecordOf: vi.fn(),
  maskedPendingOf: vi.fn(),
  nodeRecordIn: vi.fn(),
  cancelledOutputOf: vi.fn<(...args: unknown[]) => unknown>(),
  parkedOutputOf: vi.fn(),
  storedOutputOf: vi.fn(),
  interruptOf: vi.fn(),
  markedInterruptStrictOf: vi.fn(),
  interruptErrorOf: vi.fn(),
  raisedHold: vi.fn(),
  heldOutputOf: vi.fn(),
  reasonOfError: vi.fn<(...args: unknown[]) => unknown>(),
  keptEntries:
    vi.fn<(...args: unknown[]) => Promise<readonly { action: string; executionId: string }[]>>(),
  markUndoHeld: vi.fn<(...args: unknown[]) => Promise<void>>(),
  keepUnknownEffects: vi.fn<(...args: unknown[]) => Promise<void>>(),
  passWaitHasUnstored: false,
}));
vi.mock("../../src/app/cancelled-output.js", () => ({
  cancelledOutputOf: mocks.cancelledOutputOf,
  stoppedOutputOf: (
    deps: unknown,
    state: unknown,
    cause: unknown,
    compensations: unknown,
    unknownSpend?: readonly unknown[],
  ) =>
    mocks.cancelledOutputOf(deps, state, {
      cause,
      compensations,
      ...(unknownSpend === undefined ? {} : { unknownSpend }),
    }),
}));
vi.mock("../../src/app/framework-hold.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/framework-hold.js")>()),
  raisedHold: mocks.raisedHold,
  heldOutputOf: mocks.heldOutputOf,
}));
vi.mock("../../src/app/parked-output.js", () => ({ parkedOutputOf: mocks.parkedOutputOf }));
vi.mock("../../src/pii/final-output-mask.js", () => ({ storedOutputOf: mocks.storedOutputOf }));
vi.mock("../../src/app/interrupt-requests.js", () => ({
  interruptOf: mocks.interruptOf,
  markedInterruptStrictOf: mocks.markedInterruptStrictOf,
  interruptErrorOf: mocks.interruptErrorOf,
  reasonOfError: mocks.reasonOfError,
}));
vi.mock("../../src/app/compensation/kept-entries.js", () => ({
  keptEntries: mocks.keptEntries,
}));
vi.mock("../../src/app/held-undo.js", () => ({
  markUndoHeld: mocks.markUndoHeld,
}));
vi.mock("../../src/flow/runtime/compensation/unknown-effects.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../src/flow/runtime/compensation/unknown-effects.js")
  >()),
  keepUnknownEffects: mocks.keepUnknownEffects,
}));
vi.mock("../../src/app/observed-pass-wait.js", () => ({
  passWaitOfRun: () => ({
    get hasUnstored() {
      return mocks.passWaitHasUnstored;
    },
  }),
}));
vi.mock("../../src/app/run-events.js", () => ({
  observeLeg: mocks.observeLeg,
  executionEventAt: mocks.executionEventAt,
}));
vi.mock("../../src/app/tree-unwind.js", () => ({ unwindingDeps: mocks.unwindingDeps }));
vi.mock("../../src/app/tree-ends.js", () => ({
  leasedDeps: mocks.leasedDeps,
  treeOf: (state: { tenantId: string; runId: string }) => ({
    tenantId: state.tenantId,
    rootExecutionId: state.runId,
  }),
}));
vi.mock("../../src/app/result.js", () => ({
  runResultOf: mocks.runResultOf,
  reportedResultOf: mocks.maskedRecordOf,
}));
vi.mock("../../src/app/record-masks.js", () => ({ maskedPendingOf: mocks.maskedPendingOf }));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({ nodeRecordIn: mocks.nodeRecordIn }));

const RUN = { path: ["a"], startInput: "the input", contexts: "the contexts" };
const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function setup(
  options: { callSignal?: AbortSignal; record?: boolean; compensations?: unknown[] } = {},
) {
  const lease = new AbortController();
  const watch = new AbortController();
  const interruption = new AbortController();
  const assertHeld = vi.fn();
  const held = {
    lease: { signal: lease.signal, assertHeld },
    watch: { signal: watch.signal },
    undo: options.compensations === undefined ? {} : { compensations: options.compensations },
  };
  const tracked: { signal?: AbortSignal; state?: unknown } = {};
  const live = {
    interruption: interruption.signal,
    track: vi.fn(
      async (
        state: unknown,
        signal: AbortSignal,
        work: (signal: AbortSignal) => Promise<unknown>,
      ) => {
        tracked.signal = signal;
        tracked.state = state;
        return work(signal);
      },
    ),
  };
  const settle = vi.fn(() => Promise.resolve());
  const deps = { observer: { id: "observer" } };
  const parts = {
    deps,
    live,
    paused: { settle },
    trees: { id: "trees" },
    leases: { id: "leases" },
  };
  const pass = vi.fn((_deps: unknown, _signal: AbortSignal) => Promise.resolve(RUN));
  const call = {
    ...(options.callSignal === undefined ? {} : { signal: options.callSignal }),
    ...(options.record === undefined ? {} : { includeRecord: options.record }),
  };
  return {
    parts,
    held,
    call,
    pass,
    lease,
    watch,
    interruption,
    assertHeld,
    tracked,
    live,
    settle,
    deps,
  };
}

const run = (s: ReturnType<typeof setup>) =>
  observedPass(s.parts as never, STATE, s.call, s.held as never, s.pass as never);

const MOVING_DEPS = { name: "moving deps" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executionEventAt.mockReturnValue("the event");
  mocks.leasedDeps.mockReturnValue("leased deps");
  mocks.unwindingDeps.mockReturnValue(MOVING_DEPS);
  mocks.runResultOf.mockReturnValue("the result");
  mocks.maskedRecordOf.mockReturnValue("the masked output");
  mocks.maskedPendingOf.mockReturnValue("masked pending");
  mocks.reasonOfError.mockReturnValue(undefined);
  mocks.keptEntries.mockResolvedValue([]);
  mocks.markUndoHeld.mockResolvedValue(undefined);
  mocks.keepUnknownEffects.mockResolvedValue(undefined);
  mocks.passWaitHasUnstored = false;
  // observeLeg runs the leg it is given, as the real one does
  mocks.observeLeg.mockImplementation(
    (_observer: unknown, _event: unknown, leg: () => Promise<unknown>) => leg(),
  );
});

describe("#1366: one pass of a tree, observed and settled", () => {
  it("the pass runs on the leased deps made unwinding, tracked for the tree's thread; its record is masked and is the output", async () => {
    const s = setup();

    expect(await run(s)).toBe("the masked output");

    expect(mocks.leasedDeps).toHaveBeenCalledWith(s.deps, s.held.lease);
    expect(mocks.unwindingDeps).toHaveBeenCalledWith("leased deps", STATE, {
      signal: expect.any(AbortSignal),
      lease: s.held.lease,
      undo: s.held.undo,
      interrupted: expect.any(Function),
      isFenced: expect.any(Function),
    });
    expect(s.tracked.state).toBe(STATE);
    expect(s.pass).toHaveBeenCalledOnce();
    expect(s.pass.mock.calls[0]?.[0]).toMatchObject({
      ...MOVING_DEPS,
      passWait: expect.anything(),
    });
    expect(s.pass.mock.calls[0]?.[1]).toBe(s.tracked.signal);
    expect(s.settle).toHaveBeenCalledWith(RUN);
    expect(mocks.runResultOf).toHaveBeenCalledWith(RUN, false, expect.any(Function));
    expect(mocks.maskedRecordOf).toHaveBeenCalledWith("the result", s.deps, [
      "the input",
      "the contexts",
    ]);
  });

  it("the pause is settled before the result is read", async () => {
    const s = setup();
    const order: string[] = [];
    s.settle.mockImplementation(() => {
      order.push("settle");
      return Promise.resolve();
    });
    mocks.runResultOf.mockImplementation(() => {
      order.push("result");
      return "the result";
    });

    await run(s);

    expect(order).toEqual(["settle", "result"]);
  });

  it("a record is asked for only by a call that says so (`includeRecord: true`), and read per node of the deps", async () => {
    for (const [record, expected] of [
      [true, true],
      [false, false],
      [undefined, false],
    ] as const) {
      mocks.runResultOf.mockClear();
      await run(setup(record === undefined ? {} : { record }));

      const [, asked, nodeRecord] = mocks.runResultOf.mock.calls[0] as [
        unknown,
        boolean,
        (name: string) => unknown,
      ];
      expect(asked).toBe(expected);
      mocks.nodeRecordIn.mockReturnValue("the node's record");
      expect(nodeRecord("clerk")).toBe("the node's record");
      expect(mocks.nodeRecordIn).toHaveBeenLastCalledWith(
        { observer: { id: "observer" } },
        "clerk",
      );
    }
  });

  it("the tracked signal ends with the lease, the cancel watch, and the caller's own signal when there is one", async () => {
    for (const source of ["lease", "watch", "call"] as const) {
      const caller = new AbortController();
      const s = setup({ callSignal: caller.signal });
      const seen: boolean[] = [];
      s.pass.mockImplementation((_deps, signal) => {
        seen.push(signal.aborted);
        ({ lease: s.lease, watch: s.watch, call: caller })[source].abort();
        seen.push(signal.aborted);
        return Promise.resolve(RUN);
      });
      await run(s);

      expect(seen).toEqual([false, true]);
      expect(s.tracked.signal?.aborted).toBe(true);
    }
  });

  it("a caller's signal aborted before the pass ends it at once; one aborted after it is not listened to", async () => {
    const gone = setup({ callSignal: AbortSignal.abort() });
    await run(gone);
    expect(gone.tracked.signal?.aborted).toBe(true);

    const caller = new AbortController();
    const s = setup({ callSignal: caller.signal });
    await run(s);
    caller.abort();
    expect(s.tracked.signal?.aborted).toBe(false);
  });

  it("with no caller signal the tracked signal ends with the lease or the watch only, and not with the instance's interruption", async () => {
    const s = setup();
    await run(s);

    s.interruption.abort();
    expect(s.tracked.signal?.aborted).toBe(false);
    s.watch.abort();
    expect(s.tracked.signal?.aborted).toBe(true);
  });

  it("the signal of the pass's undo ends with the lease or the instance's stop — never with a cancel, the watch or the caller", async () => {
    const caller = new AbortController();
    const s = setup({ callSignal: caller.signal });
    await run(s);
    const { signal } = mocks.unwindingDeps.mock.calls[0]?.[2] as { signal: AbortSignal };

    caller.abort();
    s.watch.abort();
    expect(signal.aborted).toBe(false);
    s.interruption.abort();
    expect(signal.aborted).toBe(true);

    const other = setup();
    await run(other);
    const second = mocks.unwindingDeps.mock.calls[1]?.[2] as { signal: AbortSignal };
    other.lease.abort();
    expect(second.signal.aborted).toBe(true);
  });

  it("the leg is observed with the observer, the tree's event, and the compensations and pending a pass's failure or pause reports", async () => {
    const s = setup({ compensations: [{ id: "u1" }] });

    await run(s);

    const [observer, event, , compensations, pending] = mocks.observeLeg.mock.calls[0] as [
      unknown,
      unknown,
      unknown,
      () => unknown,
      (pending: unknown) => unknown,
    ];
    expect(observer).toBe(s.deps.observer);
    expect(event).toBe("the event");
    expect(mocks.executionEventAt).toHaveBeenCalledWith(STATE, s.deps);
    expect(compensations()).toEqual([{ id: "u1" }]);
    expect(pending("what waits")).toBe("masked pending");
    expect(mocks.maskedPendingOf).toHaveBeenCalledWith(s.deps, "what waits");
  });

  it("a pass whose undo ran nothing reports no compensations: an empty list", async () => {
    const s = setup();

    await run(s);

    const compensations = mocks.observeLeg.mock.calls[0]?.[3] as () => unknown;
    expect(compensations()).toEqual([]);
  });
});

describe("#1366: the outcome is announced only while the lease is held", () => {
  it("a leg that ended: the fence is read once after it, and its result is the outcome", async () => {
    const s = setup();

    expect(await run(s)).toBe("the masked output");

    expect(s.assertHeld).toHaveBeenCalledOnce();
  });

  it("a holder that froze past its lease: the leg's result is not announced, the fence's hand-over is thrown", async () => {
    const s = setup();
    const lost = new Error("the lease was lost");
    s.assertHeld.mockImplementation(() => {
      throw lost;
    });

    await expect(run(s)).rejects.toBe(lost);
  });

  it("a leg that failed: the fence is read first; a lost lease replaces the failure, else the failure is thrown", async () => {
    const failure = new Error("the leg failed");
    const held = setup();
    failingWith(held, failure);
    await expect(run(held)).rejects.toBe(failure);
    expect(held.assertHeld).toHaveBeenCalledOnce();

    const lostLease = setup();
    failingWith(lostLease, failure);
    const lost = new Error("the lease was lost");
    lostLease.assertHeld.mockImplementation(() => {
      throw lost;
    });
    await expect(run(lostLease)).rejects.toBe(lost);
  });
});

describe("#1366: a pass that ends on a cancel, a pause, and the marks it reads", () => {
  it("a cancel or a stop is an outcome: the cancelled output built from the error and what the undo ran", async () => {
    const cancel = new ExecutionCancelledError({ message: "cancelled" });
    const s = setup({ compensations: [{ id: "u1" }] });
    failingWith(s, cancel);
    mocks.cancelledOutputOf.mockResolvedValue("the cancelled output");

    expect(await run(s)).toBe("the cancelled output");

    expect(mocks.cancelledOutputOf).toHaveBeenCalledWith(s.deps, STATE, {
      cause: cancel,
      compensations: [{ id: "u1" }],
    });
    expect(mocks.parkedOutputOf).not.toHaveBeenCalled();
  });

  it("an operator's pause parks the tree: the parked output, nothing cancelled", async () => {
    const pause = new ExecutionPausedError();
    const s = setup();
    failingWith(s, pause);
    mocks.parkedOutputOf.mockResolvedValue("the parked output");

    expect(await run(s)).toBe("the parked output");

    expect(mocks.parkedOutputOf).toHaveBeenCalledWith(s.deps, STATE, pause);
    expect(mocks.cancelledOutputOf).not.toHaveBeenCalled();
  });

  it("#1694 a fenced holder's deferred end parks with an output that carries it and is not announced; an operator's pause is", async () => {
    const failure = new Error("declined");
    const deferred = deferredPause(new ExecutionPausedError(), failure);
    const s = setup();
    failingWith(s, deferred);
    const parked = { status: "paused" };
    mocks.parkedOutputOf.mockResolvedValue(parked);

    expect(await run(s)).toBe(parked);
    expect(deferredEndOf(parked)).toBe(failure);
    const isAnnounced = mocks.observeLeg.mock.calls[0]?.[6] as (result: object) => boolean;
    expect(isAnnounced(parked)).toBe(false);

    const plain = { status: "paused" };
    const t = setup();
    failingWith(t, new ExecutionPausedError());
    mocks.parkedOutputOf.mockResolvedValue(plain);
    expect(await run(t)).toBe(plain);
    expect(deferredEndOf(plain)).toBeUndefined();
    expect(isAnnounced(plain)).toBe(true);
  });

  it("a failure that is no cancel is thrown as it is, never turned into an output", async () => {
    const failure = new Error("the leg failed");
    const s = setup();
    failingWith(s, failure);

    await expect(run(s)).rejects.toBe(failure);

    expect(mocks.cancelledOutputOf).not.toHaveBeenCalled();
    expect(mocks.parkedOutputOf).not.toHaveBeenCalled();
  });

  it("#1694 whether the undo's holder is fenced is its own token against the tree's fence row", async () => {
    const s = setup();
    const pauseOf = vi.fn(() => Promise.resolve({ fencedThroughToken: 4 }));
    Object.assign(s.parts.leases, { pauseOf });
    Object.assign(s.held.lease, { token: 4 });
    await run(s);
    const { isFenced } = mocks.unwindingDeps.mock.calls[0]?.[2] as {
      isFenced: () => Promise<boolean>;
    };

    expect(await isFenced()).toBe(true);
    expect(pauseOf).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
    Object.assign(s.held.lease, { token: 5 });
    expect(await isFenced()).toBe(false);
    // a fence that cannot be read is none (fail open): parking would end nothing
    pauseOf.mockRejectedValueOnce(new Error("store down"));
    Object.assign(s.held.lease, { token: 4 });
    expect(await isFenced()).toBe(false);
    Object.assign(s.held.lease, { token: undefined });
    expect(await isFenced()).toBe(false);
  });

  it("the interrupt the undo asks for is the key's request, the lease row's mark when the key has none, as the error of the thread", async () => {
    const s = setup();
    await run(s);
    const { interrupted } = mocks.unwindingDeps.mock.calls[0]?.[2] as {
      interrupted: () => Promise<unknown>;
    };
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };

    mocks.interruptOf.mockResolvedValue({ kind: "keyed" });
    mocks.markedInterruptStrictOf.mockResolvedValue({ kind: "marked" });
    mocks.interruptErrorOf.mockReturnValue("the error");
    expect(await interrupted()).toBe("the error");
    expect(mocks.interruptOf).toHaveBeenCalledWith(s.parts.trees, tree, s.parts.leases);
    expect(mocks.interruptErrorOf).toHaveBeenLastCalledWith({ kind: "keyed" }, "t-1");
    expect(mocks.markedInterruptStrictOf).not.toHaveBeenCalled();

    mocks.interruptOf.mockResolvedValue(undefined);
    expect(await interrupted()).toBe("the error");
    expect(mocks.markedInterruptStrictOf).toHaveBeenCalledWith(s.parts.leases, tree);
    expect(mocks.interruptErrorOf).toHaveBeenLastCalledWith({ kind: "marked" }, "t-1");

    mocks.interruptErrorOf.mockClear();
    mocks.markedInterruptStrictOf.mockResolvedValue(undefined);
    expect(await interrupted()).toBeUndefined();
    expect(mocks.interruptErrorOf).not.toHaveBeenCalled();

    // a mark that cannot be read is not none (#1152)
    mocks.markedInterruptStrictOf.mockRejectedValueOnce(new Error("store down"));
    await expect(interrupted()).rejects.toThrow("store down");
  });

  it("the finish an end event and the A2A task hold is the output with its DTO's sensitive fields masked; no finish, the output as it is", async () => {
    const s = setup();
    await run(s);
    const masked = mocks.observeLeg.mock.calls[0]?.[5] as (result: unknown) => unknown;
    mocks.storedOutputOf.mockReturnValue("the masked finish");

    expect(masked({ output: "plain" })).toBe("plain");
    expect(mocks.storedOutputOf).not.toHaveBeenCalled();
    expect(masked({ output: "raw", finish: { name: "Reply" } })).toBe("the masked finish");
    expect(mocks.storedOutputOf).toHaveBeenCalledWith(s.deps, "Reply", "raw");
  });
});

function failingWith(s: ReturnType<typeof setup>, error: Error): void {
  s.pass.mockRejectedValue(error);
}

describe("#1458: a pass that meets a step that must not run", () => {
  it("raises the framework's hold for the reason and returns the held output; nothing is cancelled, parked or thrown", async () => {
    const s = setup();
    const hold = { reason: HoldReason.RequiredInputMissing };
    mocks.raisedHold.mockResolvedValue(hold);
    mocks.heldOutputOf.mockReturnValue("the held output");
    const error = new HeldStepError(HoldReason.RequiredInputMissing, "held");
    s.pass.mockRejectedValue(error);

    expect(await run(s)).toBe("the held output");

    expect(mocks.raisedHold).toHaveBeenCalledWith(
      s.parts,
      STATE,
      HoldReason.RequiredInputMissing,
      error,
    );
    expect(mocks.heldOutputOf).toHaveBeenCalledWith(s.deps, STATE, hold);
    expect(mocks.cancelledOutputOf).not.toHaveBeenCalled();
    expect(mocks.parkedOutputOf).not.toHaveBeenCalled();
  });

  it("a failure that is no reason to hold raises no hold", async () => {
    const s = setup();
    const failure = new Error("plain");
    s.pass.mockRejectedValue(failure);

    await expect(run(s)).rejects.toBe(failure);

    expect(mocks.raisedHold).not.toHaveBeenCalled();
    expect(mocks.heldOutputOf).not.toHaveBeenCalled();
  });

  it("includes the record when onPassEnded is set and records passWait.hasUnstored on undo", async () => {
    const s = setup({ record: false });
    const onPassEnded = vi.fn();
    (s.parts as { onPassEnded?: typeof onPassEnded }).onPassEnded = onPassEnded;
    mocks.passWaitHasUnstored = true;

    await run(s);

    expect(mocks.runResultOf).toHaveBeenCalledWith(RUN, true, expect.any(Function));
    expect(onPassEnded).toHaveBeenCalledWith("the masked output");
    expect((s.held.undo as { hasUnstoredWrites?: boolean }).hasUnstoredWrites).toBe(true);
  });

  it("returns the original cancel error when it already carries a reason", async () => {
    const s = setup();
    const err = new ExecutionCancelledError({ message: "has reason" });
    mocks.reasonOfError.mockReturnValue("user-cancelled");
    mocks.cancelledOutputOf.mockReturnValue("cancelled");
    failingWith(s, err);

    expect(await run(s)).toBe("cancelled");
    expect(mocks.interruptOf).not.toHaveBeenCalled();
  });

  it("transfers spend from an unreasoned cancel error to the stored interrupt cause, and leaves undo.hasUnstoredWrites unset when false", async () => {
    const s = setup();
    const err = new ExecutionCancelledError({ message: "no reason" });
    const found = new ExecutionCancelledError({ message: "stored reason" });
    mocks.reasonOfError.mockReturnValue(undefined);
    mocks.interruptOf.mockResolvedValue({ kind: "keyed" });
    mocks.interruptErrorOf.mockReturnValue(found);
    mocks.cancelledOutputOf.mockResolvedValue("cancelled");
    mocks.passWaitHasUnstored = false;
    const { carrySpend, unrecordedSpendOf } =
      await import("../../src/flow/runtime/carried-spend.js");
    const { executionScopeOf } = await import("../../src/flow/runtime/carried-scope.js");
    const { recordToolCost } = await import("../../src/finops/usage.js");
    const spend = recordToolCost("t", 3);
    carrySpend(err, [spend], executionScopeOf(STATE.runId));
    failingWith(s, err);

    expect(await run(s)).toBe("cancelled");
    expect(mocks.cancelledOutputOf).toHaveBeenCalledWith(s.deps, STATE, { cause: found });
    expect(unrecordedSpendOf(found, executionScopeOf(STATE.runId))).toEqual([spend]);
    expect((s.held.undo as { hasUnstoredWrites?: boolean }).hasUnstoredWrites).toBeUndefined();

    // When stored cause equals the thrown error, it is returned as-is
    const same = setup();
    mocks.interruptErrorOf.mockReturnValue(err);
    failingWith(same, err);
    await run(same);
    expect(mocks.cancelledOutputOf).toHaveBeenLastCalledWith(same.deps, STATE, { cause: err });
  });

  it("does not mark undo held when hold occurs while passSignal is live or aborted with a non-cancel error", async () => {
    const live = setup();
    mocks.raisedHold.mockResolvedValue({ reason: HoldReason.RequiredInputMissing });
    mocks.heldOutputOf.mockReturnValue("held");
    const error = new HeldStepError(HoldReason.RequiredInputMissing, "held");
    live.pass.mockRejectedValue(error);
    expect(await run(live)).toBe("held");
    expect(mocks.markUndoHeld).not.toHaveBeenCalled();

    const nonCancel = setup();
    nonCancel.pass.mockImplementation(() => {
      nonCancel.lease.abort(new Error("plain abort"));
      return Promise.reject(error);
    });
    expect(await run(nonCancel)).toBe("held");
    expect(mocks.markUndoHeld).not.toHaveBeenCalled();
  });

  it("escalates hold to EffectOutcomeUnknown when keptEntries are missing and marks undo held only on cancel", async () => {
    const s = setup();
    const hold = { reason: HoldReason.EffectOutcomeUnknown };
    mocks.raisedHold.mockResolvedValue(hold);
    mocks.heldOutputOf.mockReturnValue("held");
    mocks.keptEntries.mockResolvedValue([{ action: "pay", executionId: "e-1" }]);
    const trees = { id: "trees" };
    (s.parts.deps as { compensation?: { trees: unknown } }).compensation = { trees };
    const error = new HeldStepError(HoldReason.RequiredInputMissing, "held");
    s.pass.mockImplementation((_deps: unknown, signal: AbortSignal) => {
      s.lease.abort(new ExecutionCancelledError({ message: "cancelled" }));
      expect(signal.aborted).toBe(true);
      return Promise.reject(error);
    });

    expect(await run(s)).toBe("held");
    expect((s.held.undo as { hasUnstoredWrites?: boolean }).hasUnstoredWrites).toBe(true);
    expect(mocks.keepUnknownEffects).toHaveBeenCalledWith(
      { trees, tree: { tenantId: "acme", rootExecutionId: "root-1" } },
      "root-1",
      [{ name: "pay", executionId: "e-1" }],
    );
    expect(mocks.raisedHold).toHaveBeenCalledWith(
      s.parts,
      STATE,
      HoldReason.EffectOutcomeUnknown,
      error,
    );
    expect(mocks.markUndoHeld).toHaveBeenCalledWith(
      s.parts,
      STATE,
      HoldReason.EffectOutcomeUnknown,
    );
  });

  it("does not mark undo held when aborted by a pause, and handles missing compensation.trees", async () => {
    const s = setup();
    mocks.raisedHold.mockResolvedValue({ reason: HoldReason.EffectOutcomeUnknown });
    mocks.heldOutputOf.mockReturnValue("held");
    mocks.keptEntries.mockResolvedValue([{ action: "pay", executionId: "e-1" }]);
    const error = new HeldStepError(HoldReason.RequiredInputMissing, "held");
    s.pass.mockImplementation(() => {
      s.lease.abort(new ExecutionPausedError({ message: "paused" }));
      return Promise.reject(error);
    });

    expect(await run(s)).toBe("held");
    expect(mocks.keepUnknownEffects).not.toHaveBeenCalled();
    expect(mocks.markUndoHeld).not.toHaveBeenCalled();
  });

  it("handles a hold raised before live.track sets passSignal without throwing", async () => {
    const s = setup();
    mocks.raisedHold.mockResolvedValue({ reason: HoldReason.RequiredInputMissing });
    mocks.heldOutputOf.mockReturnValue("held");
    const error = new HeldStepError(HoldReason.RequiredInputMissing, "held");
    s.live.track.mockRejectedValueOnce(error);

    expect(await run(s)).toBe("held");
    expect(mocks.markUndoHeld).not.toHaveBeenCalled();
  });
});
