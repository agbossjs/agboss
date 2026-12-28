/**
 * #1356 (cancel shard) — an operator's request to end a tree early as its keys and lease row keep it (#1341b): the
 * value a key keeps, the request a value says, where a request is read and how a store error reads, and the error that
 * ends the run.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CANCEL_REQUEST_KEY,
  HELD_STOP_KEY,
  InterruptKind,
  interruptCauseOf,
  interruptErrorOf,
  interruptOf,
  interruptOfMarks,
  isStop,
  markedInterruptOf,
  markedInterruptStrictOf,
  maskedOperatorReason,
  reasonOfError,
  requestValueOf,
  STOPPED_STOP_REASON,
  stopModeOf,
  withReasonAsked,
} from "../../src/app/interrupt-requests.js";
import { pausedErrorOf } from "../../src/app/paused-tree.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionStoppedError } from "../../src/app/lease-stopped.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { workTenantId } from "../../src/flow/context/tenant-scope.js";
import { RequestChecks } from "../../src/app/request-checks.js";
import { deferredCauseOf, deferredPause } from "../../src/app/deferred-end.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { stopTransitionOf, writeStopRequest } from "../../src/app/stop-requests.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

describe("maskedOperatorReason", () => {
  it("is the reason as given when there is no mask, or no reason", async () => {
    expect(await maskedOperatorReason({}, "acme", "why")).toBe("why");
    expect(await maskedOperatorReason({}, "acme", undefined)).toBeUndefined();
    const value = vi.fn(() => Promise.resolve("masked"));
    const deps = { pii: { observability: { value } } };
    expect(await maskedOperatorReason(deps, "acme", undefined)).toBeUndefined();
    expect(value).not.toHaveBeenCalled();
  });

  it("is what the mask makes of the reason, as the data of the tree's tenant", async () => {
    const value = vi.fn((text: unknown) => Promise.resolve(`<${workTenantId()}: ${String(text)}>`));
    const deps = { pii: { observability: { value } } };
    expect(await maskedOperatorReason(deps, "acme", "why")).toBe("<acme: why>");
  });
});

describe("requestValueOf", () => {
  it("keeps a stop's kind, its mode and reason, and never an undefined", () => {
    expect(
      requestValueOf({
        kind: InterruptKind.Stop,
        requestedAt: "t",
        ownerId: "o",
        mode: InterruptMode.AfterStep,
        reason: "r",
      }),
    ).toStrictEqual({
      kind: "stop",
      requestedAt: "t",
      ownerId: "o",
      mode: "after-step",
      reason: "r",
    });
    expect(requestValueOf({ requestedAt: "t", ownerId: null })).toStrictEqual({
      requestedAt: "t",
      ownerId: null,
    });
    expect(
      requestValueOf({ kind: InterruptKind.Cancel, requestedAt: "t", ownerId: null }),
    ).toStrictEqual({ requestedAt: "t", ownerId: null });
    expect(
      requestValueOf({
        requestedAt: "t",
        ownerId: null,
        mode: undefined,
        reason: undefined,
      }),
    ).toStrictEqual({ requestedAt: "t", ownerId: null });
    expect(
      requestValueOf({ requestedAt: "t", ownerId: null, mode: InterruptMode.Immediate }),
    ).toStrictEqual({ requestedAt: "t", ownerId: null, mode: "immediate" });
  });
});

/** A tree store holding `value` under the request key. */
const holding = async (value: unknown) => {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  await trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, value as never);
  return trees;
};

describe("interruptOf", () => {
  it("is undefined when no key is held", async () => {
    expect(
      await interruptOf(new InMemoryExecutionTreeRepository(new InMemoryDatabase()), TREE),
    ).toBeUndefined();
  });

  it("reads a stop by its kind, its AfterStep mode and its text reason", async () => {
    const trees = await holding({ kind: "stop", mode: "after-step", reason: "why" });
    expect(await interruptOf(trees, TREE)).toStrictEqual({
      kind: "stop",
      mode: "after-step",
      reason: "why",
    });
  });

  it("reads a stop that is not AfterStep as Immediate, and a reason that is no text as none", async () => {
    expect(
      await interruptOf(await holding({ kind: "stop", mode: "immediate", reason: 4 }), TREE),
    ).toStrictEqual({
      kind: "stop",
      mode: "immediate",
    });
    expect(await interruptOf(await holding({ kind: "stop", mode: "bogus" }), TREE)).toStrictEqual({
      kind: "stop",
      mode: "immediate",
    });
    expect(await interruptOf(await holding({ kind: "stop" }), TREE)).toStrictEqual({
      kind: "stop",
      mode: "immediate",
    });
  });

  it("reads any other value as a cancel, Immediate whatever its mode, with its reason", async () => {
    expect(
      await interruptOf(await holding({ mode: "after-step", reason: "x" }), TREE),
    ).toStrictEqual({
      kind: "cancel",
      mode: "immediate",
      reason: "x",
    });
    expect(await interruptOf(await holding({ kind: "other" }), TREE)).toStrictEqual({
      kind: "cancel",
      mode: "immediate",
    });
    // a value that is no object — text, a number, a list, null, true — is a cancel with nothing in it
    for (const value of ["stop", 3, ["kind", "stop"], null, true]) {
      expect(await interruptOf(await holding(value), TREE)).toStrictEqual({
        kind: "cancel",
        mode: "immediate",
      });
    }
  });

  it("is outranked by a cancel marked on the lease row after a stop, and only a stop is", async () => {
    const isCancelRequested = vi.fn(() => Promise.resolve(true));
    const stop = await holding({ kind: "stop", mode: "after-step", reason: "r" });
    expect(await interruptOf(stop, TREE, { isCancelRequested })).toStrictEqual({
      kind: "cancel",
      mode: "immediate",
    });
    expect(isCancelRequested).toHaveBeenCalledWith(TREE);
    // a cancel's key is read without asking the row
    isCancelRequested.mockClear();
    expect(
      await interruptOf(await holding({ reason: "c" }), TREE, { isCancelRequested }),
    ).toStrictEqual({
      kind: "cancel",
      mode: "immediate",
      reason: "c",
    });
    expect(isCancelRequested).not.toHaveBeenCalled();
    // a row with no cancel leaves the stop; a lease reader that does not answer true too
    expect(
      await interruptOf(stop, TREE, { isCancelRequested: () => Promise.resolve(false) }),
    ).toMatchObject({ kind: "stop", mode: "after-step" });
  });

  it("reads a store error as none", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    vi.spyOn(trees, "findByIdInTree").mockRejectedValue(new Error("down"));
    expect(await interruptOf(trees, TREE)).toBeUndefined();
    const stop = await holding({ kind: "stop" });
    expect(
      await interruptOf(stop, TREE, { isCancelRequested: () => Promise.reject(new Error("down")) }),
    ).toBeUndefined();
  });
});

describe("markedInterruptOf", () => {
  const marked = (isCancelRequested: boolean, stop?: { readonly mode: InterruptMode }) => ({
    markedOf: () => Promise.resolve({ isCancelRequested, ...(stop === undefined ? {} : { stop }) }),
  });

  it("is a cancel when the row says so, even beside a stop", async () => {
    expect(
      await markedInterruptOf(marked(true, { mode: InterruptMode.AfterStep }) as never, TREE),
    ).toStrictEqual({ kind: "cancel", mode: "immediate" });
  });

  it("is the stop of the row with its mode, or none", async () => {
    expect(
      await markedInterruptOf(marked(false, { mode: InterruptMode.AfterStep }) as never, TREE),
    ).toStrictEqual({ kind: "stop", mode: "after-step" });
    expect(await markedInterruptOf(marked(false) as never, TREE)).toBeUndefined();
  });

  it("reads a store error as none", async () => {
    expect(
      await markedInterruptOf({ markedOf: () => Promise.reject(new Error("down")) }, TREE),
    ).toBeUndefined();
  });
});

describe("markedInterruptStrictOf (#1238)", () => {
  it("reads the marks as markedInterruptOf does", async () => {
    const row = (marks: object) => ({ markedOf: () => Promise.resolve(marks) });
    expect(
      await markedInterruptStrictOf(row({ isCancelRequested: true }) as never, TREE),
    ).toStrictEqual({ kind: "cancel", mode: "immediate" });
    expect(
      await markedInterruptStrictOf(
        row({ isCancelRequested: false, stop: { mode: InterruptMode.AfterStep } }) as never,
        TREE,
      ),
    ).toStrictEqual({ kind: "stop", mode: "after-step" });
    expect(
      await markedInterruptStrictOf(row({ isCancelRequested: false }) as never, TREE),
    ).toBeUndefined();
  });

  it("rethrows a store error: a lease take never reads it as no cancel", async () => {
    await expect(
      markedInterruptStrictOf({ markedOf: () => Promise.reject(new Error("down")) }, TREE),
    ).rejects.toThrow("down");
  });
});

describe("the error of a request", () => {
  it("is a stop's or a cancel's, with its place and reason in details", () => {
    const stopped = interruptErrorOf({ kind: InterruptKind.Stop, reason: "why" }, "t-1", " here");
    expect(stopped).toBeInstanceOf(ExecutionStoppedError);
    expect(stopped.message).toBe('thread "t-1" was stopped here');
    expect(stopped.details).toStrictEqual({ reason: "why" });
    const cancelled = interruptErrorOf({ kind: InterruptKind.Cancel }, "t-1");
    expect(cancelled).not.toBeInstanceOf(ExecutionStoppedError);
    expect(cancelled.message).toBe('thread "t-1" was cancelled');
    expect(cancelled.details).toBeUndefined();
    expect(interruptErrorOf({ kind: InterruptKind.Stop }, "t-1").message).toBe(
      'thread "t-1" was stopped',
    );
    expect(
      interruptErrorOf({ kind: InterruptKind.Cancel, reason: "r" }, "t-1").details,
    ).toStrictEqual({
      reason: "r",
    });
  });

  it("gives its reason back only when it is a text of a cancel or stop", () => {
    expect(reasonOfError(interruptErrorOf({ kind: InterruptKind.Stop, reason: "why" }, "t"))).toBe(
      "why",
    );
    expect(reasonOfError(interruptErrorOf({ kind: InterruptKind.Cancel }, "t"))).toBeUndefined();
    expect(reasonOfError(new Error("plain"))).toBeUndefined();
    const notText = new ExecutionCancelledError({ details: { reason: 5 } });
    expect(reasonOfError(notText)).toBeUndefined();
    expect(reasonOfError("text")).toBeUndefined();
  });

  it("is a stop for a stop and what a stop caused, not for anything else", () => {
    const stop = new ExecutionStoppedError();
    expect(isStop(stop)).toBe(true);
    expect(isStop(new Error("x", { cause: stop }))).toBe(true);
    expect(isStop(new Error("x", { cause: new Error("y", { cause: stop }) }))).toBe(true);
    expect(isStop(new ExecutionCancelledError())).toBe(false);
    expect(isStop(new Error("x", { cause: "text" }))).toBe(false);
    expect(isStop("stop")).toBe(false);
    expect(isStop(undefined)).toBe(false);
  });

  it("names the reason of a stopped record", () => {
    expect(STOPPED_STOP_REASON).toBe("the run was stopped");
  });
});

describe("stopModeOf", () => {
  const request = { kind: InterruptKind.Stop, mode: InterruptMode.AfterStep } as const;

  it("is the request's mode for a cancel, or without a lease reader", async () => {
    const stopOf = vi.fn(() => Promise.resolve({ mode: InterruptMode.Immediate }));
    expect(
      await stopModeOf(
        { kind: InterruptKind.Cancel, mode: InterruptMode.AfterStep },
        { stopOf },
        TREE,
      ),
    ).toBe("after-step");
    expect(stopOf).not.toHaveBeenCalled();
    expect(await stopModeOf(request, undefined, TREE)).toBe("after-step");
  });

  it("is the mode the lease mark escalated to, else the request's, also when the row fails", async () => {
    expect(
      await stopModeOf(
        request,
        { stopOf: () => Promise.resolve({ mode: InterruptMode.Immediate }) },
        TREE,
      ),
    ).toBe("immediate");
    expect(await stopModeOf(request, { stopOf: () => Promise.resolve(undefined) }, TREE)).toBe(
      "after-step",
    );
    expect(
      await stopModeOf(request, { stopOf: () => Promise.reject(new Error("down")) }, TREE),
    ).toBe("after-step");
  });
});

describe("interruptCauseOf", () => {
  it("is the error of the key's request, else of the lease row's mark, else a cancel", async () => {
    const leases = (isCancelRequested: boolean, stop?: { readonly mode: InterruptMode }) =>
      ({
        isCancelRequested: () => Promise.resolve(isCancelRequested),
        markedOf: () =>
          Promise.resolve({ isCancelRequested, ...(stop === undefined ? {} : { stop }) }),
      }) as never;
    const withKey = await holding({ kind: "stop", reason: "key" });
    const keyed = await interruptCauseOf({ trees: withKey, leases: leases(false) }, TREE, "t-9");
    expect(keyed).toBeInstanceOf(ExecutionStoppedError);
    expect(keyed.details).toStrictEqual({ reason: "key" });
    const empty = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    expect(
      await interruptCauseOf(
        { trees: empty, leases: leases(false, { mode: InterruptMode.Immediate }) },
        TREE,
        "t-9",
      ),
    ).toBeInstanceOf(ExecutionStoppedError);
    const nothing = await interruptCauseOf({ trees: empty, leases: leases(false) }, TREE, "t-9");
    expect(nothing).not.toBeInstanceOf(ExecutionStoppedError);
    expect(nothing.message).toBe('thread "t-9" was cancelled');
  });

  it("#1152: a key or a mark that cannot be read is no cancel: the store's error is thrown", async () => {
    const failure = new Error("connection reset");
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const leases = {
      isCancelRequested: () => Promise.resolve(false),
      markedOf: () => Promise.reject(failure),
    } as never;
    await expect(interruptCauseOf({ trees, leases }, TREE, "t-9")).rejects.toBe(failure);
    vi.spyOn(trees, "findByIdInTree").mockRejectedValue(failure);
    const marked = { markedOf: () => Promise.resolve({ isCancelRequested: false }) } as never;
    await expect(interruptCauseOf({ trees, leases: marked }, TREE, "t-9")).rejects.toBe(failure);
  });
});

describe("RequestChecks", () => {
  const thread = { tenantId: "acme", threadId: "t-1" };

  it("runs the checks of a thread, in order, and counts them", async () => {
    const checks = new RequestChecks();
    const order: string[] = [];
    checks.watching(thread, () => Promise.resolve(void order.push("a")));
    checks.watching(thread, () => Promise.resolve(void order.push("b")));
    checks.watching({ ...thread, threadId: "t-2" }, () =>
      Promise.resolve(void order.push("other")),
    );
    expect(await checks.checked(thread)).toBe(2);
    expect(order).toStrictEqual(["a", "b"]);
    expect(await checks.checked({ tenantId: "acme", threadId: "none" })).toBe(0);
  });

  it("forgets a check once removed, and the thread with its last one", async () => {
    const checks = new RequestChecks();
    const first = vi.fn(() => Promise.resolve());
    const second = vi.fn(() => Promise.resolve());
    const removeFirst = checks.watching(thread, first);
    const removeSecond = checks.watching(thread, second);
    removeFirst();
    expect(await checks.checked(thread)).toBe(1);
    expect(first).not.toHaveBeenCalled();
    removeSecond();
    expect(await checks.checked(thread)).toBe(0);
    // a thread watched again after it was emptied has its own set, which an old remover leaves alone
    const third = vi.fn(() => Promise.resolve());
    const removeThird = checks.watching(thread, third);
    removeSecond();
    removeFirst();
    expect(await checks.checked(thread)).toBe(1);
    removeThird();
    expect(await checks.checked(thread)).toBe(0);
  });

  it("deletes the thread's key with its last check, and never the key a newer set took", () => {
    const spy = vi.spyOn(Map.prototype, "delete");
    const deleted = (): unknown[] =>
      spy.mock.calls.map(([key]): unknown => key).filter((key) => String(key).includes("t-1"));
    try {
      const checks = new RequestChecks();
      const first = vi.fn(() => Promise.resolve());
      const second = vi.fn(() => Promise.resolve());
      const removeFirst = checks.watching(thread, first);
      const removeSecond = checks.watching(thread, second);
      removeFirst();
      expect(deleted()).toStrictEqual([]);
      removeSecond();
      expect(deleted()).toStrictEqual([JSON.stringify(["acme", "t-1"])]);
      const removeThird = checks.watching(
        thread,
        vi.fn(() => Promise.resolve()),
      );
      removeSecond();
      expect(deleted()).toHaveLength(1);
      removeThird();
      expect(deleted()).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the set of a thread whose key was taken by a newer set when an old remover runs last", async () => {
    const checks = new RequestChecks();
    const a = vi.fn(() => Promise.resolve());
    const removeA = checks.watching(thread, a);
    const b = vi.fn(() => Promise.resolve());
    const removeB = checks.watching(thread, b);
    removeA();
    removeB();
    const c = vi.fn(() => Promise.resolve());
    checks.watching(thread, c);
    removeA();
    removeB();
    expect(await checks.checked(thread)).toBe(1);
    expect(c).toHaveBeenCalledTimes(1);
  });
});

describe("the stop request", () => {
  it("is a history row of Stopping, with its actor and reason only when given", () => {
    const thread = { tenantId: "acme", threadId: "t-1" };
    expect(stopTransitionOf(thread, { ownerId: null })).toStrictEqual({
      tenantId: "acme",
      threadId: "t-1",
      toStatus: "stopping",
      trigger: "stop",
    });
    expect(stopTransitionOf(thread, { ownerId: "op", reason: "why" })).toStrictEqual({
      tenantId: "acme",
      threadId: "t-1",
      toStatus: "stopping",
      trigger: "stop",
      actor: "op",
      reason: "why",
    });
  });

  it("writes the lease mark with its row, then the tree key with a stop's value", async () => {
    const requestStop = vi.fn(() => Promise.resolve(true));
    const markedOf = vi.fn(() => Promise.resolve({ isCancelRequested: false }));
    const pauseOf = () => Promise.resolve({});
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const request = {
      requestedAt: "t",
      ownerId: "op",
      mode: InterruptMode.AfterStep,
      reason: "why",
    };
    await writeStopRequest({ leases: { requestStop, markedOf, pauseOf } as never, trees }, TREE, {
      ...request,
      threadId: "t-1",
    });
    expect(requestStop).toHaveBeenCalledWith(TREE, "after-step", {
      tenantId: "acme",
      threadId: "t-1",
      toStatus: "stopping",
      trigger: "stop",
      actor: "op",
      reason: "why",
    });
    expect(await trees.findByIdInTree(TREE, CANCEL_REQUEST_KEY)).toStrictEqual({
      kind: "stop",
      requestedAt: "t",
      ownerId: "op",
      mode: "after-step",
      reason: "why",
    });
    // no thread: the mark is written without a row
    requestStop.mockClear();
    await writeStopRequest(
      { leases: { requestStop, markedOf, pauseOf } as never, trees },
      TREE,
      request,
    );
    expect(requestStop).toHaveBeenCalledWith(TREE, "after-step", undefined);
  });

  it("#1763: of a held tree, outranks the cancel asked before it; of any other, the cancel stands", async () => {
    const request = { requestedAt: "t", ownerId: null, mode: InterruptMode.AfterStep };
    const kindAfter = async (marks: object): Promise<string> => {
      const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
      await trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, { requestedAt: "s", ownerId: null });
      const leases = {
        requestStop: () => Promise.resolve(true),
        markedOf: () => Promise.resolve({ isCancelRequested: true, isHeldStop: "hold" in marks }),
        pauseOf: () => Promise.resolve(marks),
        isCancelRequested: () => Promise.resolve(true),
      } as never;
      await writeStopRequest({ leases, trees }, TREE, request);
      return (await interruptCauseOf({ leases, trees }, TREE, "t-1")).message;
    };
    expect(await kindAfter({ hold: { reason: "checkpoint-unreadable" } })).toContain("was stopped");
    expect(await kindAfter({})).toContain("was cancelled");

    const heldTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const heldLeases = {
      requestStop: () => Promise.resolve(true),
      markedOf: () => Promise.resolve({ isCancelRequested: true, isHeldStop: true }),
    } as never;
    await writeStopRequest({ leases: heldLeases, trees: heldTrees }, TREE, request);
    expect(await heldTrees.findByIdInTree(TREE, HELD_STOP_KEY)).toStrictEqual({
      kind: "stop",
      requestedAt: "t",
      ownerId: null,
      mode: "after-step",
    });

    const plainTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const plainLeases = {
      requestStop: () => Promise.resolve(true),
      markedOf: () => Promise.resolve({ isCancelRequested: true, isHeldStop: false }),
    } as never;
    await writeStopRequest({ leases: plainLeases, trees: plainTrees }, TREE, request);
    expect(await plainTrees.findByIdInTree(TREE, HELD_STOP_KEY)).toBeUndefined();
  });

  it("throws AlreadyTerminal when requestStop rejects because the tree is already ending", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const leases = {
      requestStop: () => Promise.resolve(false),
      markedOf: () => Promise.resolve({ isCancelRequested: false }),
    } as never;
    const request = { requestedAt: "t", ownerId: null, mode: InterruptMode.AfterStep };

    await expect(writeStopRequest({ leases, trees }, TREE, request)).rejects.toSatisfy(
      (error) =>
        error instanceof ExecutionError.AlreadyTerminal &&
        error.message ===
          `execution ${TREE.rootExecutionId} is not stopped: it is ending and what it did is being undone — if it stays at rest, its hold was lifted halfway: lift it again`,
    );
  });
});

describe("interruptOfMarks, HELD_STOP_KEY, outranked fallback, withReasonAsked, and deep isStop", () => {
  it("interruptOfMarks handles held stops with and without a stop mode", () => {
    expect(HELD_STOP_KEY).toBe("@agboss/held-stop");
    expect(
      interruptOfMarks({
        isCancelRequested: true,
        isHeldStop: true,
        stop: { mode: InterruptMode.Immediate },
      }),
    ).toStrictEqual({ kind: InterruptKind.Stop, mode: InterruptMode.Immediate });
    expect(interruptOfMarks({ isCancelRequested: true, isHeldStop: true })).toStrictEqual({
      kind: InterruptKind.Stop,
      mode: InterruptMode.AfterStep,
    });
    expect(interruptOfMarks({ isCancelRequested: true })).toStrictEqual({
      kind: InterruptKind.Cancel,
      mode: InterruptMode.Immediate,
    });
  });

  it("interruptCauseOf treats a held-stop mark without its key as a stop", async () => {
    const trees = await holding({ requestedAt: "s", ownerId: null });
    const leases = {
      markedOf: () => Promise.resolve({ isCancelRequested: true, isHeldStop: true }),
      isCancelRequested: () => Promise.resolve(true),
    } as never;

    const cause = await interruptCauseOf({ leases, trees }, TREE, "t-1");
    expect(cause).toBeInstanceOf(ExecutionStoppedError);
  });

  it("withReasonAsked enriches only unreasoned non-pause cancel/stop errors of the same kind", async () => {
    const plain = new Error("plain");
    const asked = vi.fn(() =>
      Promise.resolve(new ExecutionCancelledError({ message: "c", details: { reason: "why" } })),
    );
    expect(await withReasonAsked(plain, asked)).toBe(plain);
    const pauseErr = pausedErrorOf("t-1");
    expect(await withReasonAsked(pauseErr, asked)).toBe(pauseErr);

    const already = new ExecutionCancelledError({ message: "c", details: { reason: "kept" } });
    expect(await withReasonAsked(already, asked)).toBe(already);
    expect(asked).not.toHaveBeenCalled();

    const bareCancel = new ExecutionCancelledError({ message: "c" });
    expect(await withReasonAsked(bareCancel, undefined)).toBe(bareCancel);
    const enriched = await withReasonAsked(bareCancel, asked);
    expect(reasonOfError(enriched)).toBe("why");

    const stopWithReason = new ExecutionStoppedError({
      message: "s",
      details: { reason: "op-stop" },
    });
    // mismatched kind: stop reason must not replace a cancel error
    expect(await withReasonAsked(bareCancel, () => Promise.resolve(stopWithReason))).toBe(
      bareCancel,
    );
    // matched kind: stop reason replaces a bare stop error
    const bareStop = new ExecutionStoppedError({ message: "s" });
    expect(await withReasonAsked(bareStop, () => Promise.resolve(stopWithReason))).toBe(
      stopWithReason,
    );
  });

  it("isStop traverses arbitrarily deep error chains", () => {
    let err: Error = new ExecutionStoppedError({ message: "stopped" });
    // MAX_ERROR_WALK is 4096; exceed it to require limit: Number.POSITIVE_INFINITY
    for (let i = 0; i < 4100; i += 1) err = new Error(`wrap-${String(i)}`, { cause: err });
    expect(isStop(err)).toBe(true);
  });

  it("deferredCauseOf traverses arbitrarily deep error chains", () => {
    const cause = new Error("original");
    let err: Error = deferredPause(new Error("deferred"), cause);
    for (let i = 0; i < 4100; i += 1) err = new Error(`wrap-${String(i)}`, { cause: err });
    expect(deferredCauseOf(err)).toBe(cause);
  });
});
