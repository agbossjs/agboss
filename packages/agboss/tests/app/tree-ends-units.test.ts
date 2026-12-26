/**
 * #633 (recovery shard) — a pass's deps and a tree's end (`tree-ends.ts`) on their own: the pass's
 * checkpoint writes renew its lease, its remote waits yield it and its children's deps carry it —
 * only where the deps have them —; an ended tree forgets its keys, its queued children, its branch
 * errors and its pauses, and a pass that ended forgets its undo mirror; parts an application lacks
 * are skipped.
 */
import { describe, expect, it, vi } from "vitest";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import { forgetTree, leasedGraphDeps, passEnded } from "../../src/app/tree-ends.js";
import type { GraphDeps } from "../../src/graph/deps.js";

const mocks = vi.hoisted(() => ({
  closeTreePauses: vi.fn(() => Promise.resolve()),
  cleanupsRan: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../src/app/tree-end-pauses.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/tree-end-pauses.js")>()),
  closeTreePauses: mocks.closeTreePauses,
}));
vi.mock("../../src/flow/runtime/interrupt-wait.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/flow/runtime/interrupt-wait.js")>()),
  cleanupsRan: mocks.cleanupsRan,
}));

const END = { cause: new Error("ended") };

const yieldWhile = vi.fn(<T>(wait: () => Promise<T>) => wait());
const lease = { yieldWhile } as never;

const graphDeps = (parts: Record<string, unknown>) => parts as never;

const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };

describe("#633: leasedGraphDeps", () => {
  it("no pause store: the deps with the lease only", () => {
    const deps = graphDeps({ graph: "g" });

    expect(leasedGraphDeps(deps, lease)).toEqual({ graph: "g", lease });
  });

  it("a pause store but no remote children nor children: no yield and no child deps made up", () => {
    const leased = leasedGraphDeps(graphDeps({ pause: { checkpointer: {} } }), lease);

    expect(Object.keys(leased).sort()).toEqual(["lease", "pause"]);
  });

  it("remote children: their waits yield the pass's lease", async () => {
    const deps = graphDeps({ pause: { checkpointer: {} }, remoteChildren: { queue: "q" } });
    const leased = leasedGraphDeps(deps, lease);

    await expect(leased.remoteChildren?.yieldWhile?.(() => Promise.resolve(7))).resolves.toBe(7);
    expect(yieldWhile).toHaveBeenCalledOnce();
    expect(leased.remoteChildren).toMatchObject({ queue: "q" });
  });

  it("remote children: the lease is confirmed by a renewal and by its own fence (#1897)", async () => {
    const calls: string[] = [];
    const lost = new Error("the lease is lost");
    const held = {
      tenantId: "acme",
      leaseExecutionId: "root-1",
      // no token of a frame while it is yielded: the store's row still has it
      token: undefined,
      storedToken: 7,
      renew: () => Promise.resolve(void calls.push("renew")),
      assertHeld: () => {
        calls.push("assertHeld");
        if (calls.length > 2) throw lost;
      },
    } as never;
    const deps = graphDeps({ pause: { checkpointer: {} }, remoteChildren: { queue: "q" } });
    const children = leasedGraphDeps(deps, held).remoteChildren;

    expect(await children?.confirmHeld?.()).toEqual({ leaseExecutionId: "root-1", token: 7 });
    expect(calls).toEqual(["renew", "assertHeld"]);
    await expect(children?.confirmHeld?.()).rejects.toBe(lost);
  });

  it("remote children: a lease that is held no more by then is a lost one (#1897)", async () => {
    const held = {
      tenantId: "acme",
      leaseExecutionId: "root-1",
      storedToken: undefined,
      renew: () => Promise.resolve(),
      assertHeld: () => undefined,
    } as never;
    const deps = graphDeps({ pause: { checkpointer: {} }, remoteChildren: { queue: "q" } });

    await expect(leasedGraphDeps(deps, held).remoteChildren?.confirmHeld?.()).rejects.toMatchObject(
      { code: "execution.lease-lost", rootExecutionId: "root-1" },
    );
  });

  it("remote children: what stops the lease's next step is told to their waits (#1882)", () => {
    const stopped = new Error("paused");
    const deps = graphDeps({ pause: { checkpointer: {} }, remoteChildren: { queue: "q" } });
    const leased = leasedGraphDeps(deps, { yieldWhile, stoppedAfterStep: stopped } as never);

    expect(leased.remoteChildren?.stoppedAfterStep?.()).toBe(stopped);
  });

  it("children: each child's deps leased as well; a workflow with none stays none", () => {
    const child = graphDeps({ graph: "child" });
    const deps = graphDeps({
      pause: { checkpointer: {} },
      childDepsOf: (workflow: unknown) => (workflow === "known" ? child : undefined),
    });
    const leased = leasedGraphDeps(deps, lease);

    expect(leased.childDepsOf?.("known" as never)).toEqual({ graph: "child", lease });
    expect(leased.childDepsOf?.("unknown" as never)).toBeUndefined();
  });
});

describe("#633: forgetTree and passEnded", () => {
  it("an application without queue, branch errors or pauses: only its keys go", async () => {
    const deleteAllInTree = vi.fn(() => Promise.resolve());
    mocks.closeTreePauses.mockClear();

    const markOwnerCompleted = vi.fn(() => Promise.resolve());
    const forgetStatusHistory = vi.fn(() => Promise.resolve());

    await forgetTree(
      {
        deps: {
          container: { get: () => ({ markOwnerCompleted }) },
          config: { name: "w" },
          turns: { forgetStatusHistory },
          steering: { leases: { pendingSteerOf: () => Promise.resolve(undefined) } },
        },
        trees: { deleteAllInTree },
        clock: { now: () => new Date(0) },
      } as never,
      STATE,
      END.cause,
    );

    expect(deleteAllInTree).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(mocks.closeTreePauses).not.toHaveBeenCalled();
    // its files age from the tree's end (#1316)
    expect(markOwnerCompleted).toHaveBeenCalledExactlyOnceWith({
      tenantId: "acme",
      ownerId: "root-1",
      workflow: "w",
      completedAt: new Date(0),
    });
    // no history is kept: the thread's status history goes with its tree (#1341d)
    expect(forgetStatusHistory).toHaveBeenCalledExactlyOnceWith("acme", "thread-1");
  });

  it("an application that keeps a history keeps the thread's status history with it", async () => {
    const forgetStatusHistory = vi.fn(() => Promise.resolve());

    await forgetTree(
      {
        deps: {
          container: { get: () => ({ markOwnerCompleted: () => Promise.resolve() }) },
          config: { name: "w" },
          turns: { forgetStatusHistory },
          steering: { leases: { pendingSteerOf: () => Promise.resolve(undefined) } },
          executionHistory: {},
        },
        trees: { deleteAllInTree: () => Promise.resolve() },
        clock: { now: () => new Date(0) },
      } as never,
      STATE,
      END.cause,
    );

    expect(forgetStatusHistory).not.toHaveBeenCalled();
  });

  it("with all of them: the queued children, branch errors and waiting pauses go too", async () => {
    const deleteAllByTenantIdAndRootExecutionId = vi.fn(() => Promise.resolve());
    const forgetExecution = vi.fn();
    const deleteThread = vi.fn(() => Promise.resolve());
    const pause = { pauses: {}, checkpointer: { deleteThread } };
    mocks.closeTreePauses.mockClear();
    const deps = {
      remoteChildren: { queue: { deleteAllByTenantIdAndRootExecutionId } },
      branchErrors: { forgetExecution },
      pause,
      container: { get: () => ({ markOwnerCompleted: () => Promise.resolve() }) },
      config: { name: "w" },
      turns: { forgetStatusHistory: () => Promise.resolve() },
      steering: { leases: { pendingSteerOf: () => Promise.resolve(undefined) } },
    };

    await forgetTree(
      {
        deps,
        trees: { deleteAllInTree: () => Promise.resolve() },
        clock: { now: () => new Date(0) },
      } as never,
      STATE,
      END.cause,
    );

    expect(deleteAllByTenantIdAndRootExecutionId).toHaveBeenCalledWith("acme", "root-1");
    expect(forgetExecution).toHaveBeenCalledWith("root-1");
    // #1321d: the tree's checkpoint threads go, the root's with its children's (the saver's one call)
    expect(deleteThread).toHaveBeenCalledExactlyOnceWith("root-1");
    expect(mocks.closeTreePauses).toHaveBeenCalledWith(
      expect.objectContaining({ stores: pause }),
      { tenantId: "acme", rootExecutionId: "root-1", threadId: "thread-1" },
      END,
      new Date(0),
    );
  });

  it("#1152: its keys, which say what was undone, go after its checkpoint: an end cut before that leaves them", async () => {
    const order: string[] = [];
    const step =
      (name: string, isFailing = false) =>
      () => {
        order.push(name);
        return isFailing ? Promise.reject(new Error("connection reset")) : Promise.resolve();
      };
    const partsWith = (isFailing: boolean) =>
      ({
        deps: {
          pause: { pauses: {}, checkpointer: { deleteThread: step("checkpoint", isFailing) } },
          container: { get: () => ({ markOwnerCompleted: step("files") }) },
          config: { name: "w" },
          turns: { forgetStatusHistory: () => Promise.resolve() },
          steering: { leases: { pendingSteerOf: () => Promise.resolve(undefined) } },
        },
        trees: { deleteAllInTree: step("keys") },
        clock: { now: () => new Date(0) },
      }) as never;

    await expect(forgetTree(partsWith(true), STATE)).rejects.toThrow("connection reset");
    expect(order).toEqual(["files", "checkpoint"]);
    order.length = 0;
    await forgetTree(partsWith(false), STATE);
    expect(order).toEqual(["files", "checkpoint", "keys"]);
  });

  it("a tree that finished closes a pause it still had with the finish as its cause; an end that is no Error is made one", async () => {
    mocks.closeTreePauses.mockClear();
    const parts = {
      deps: {
        pause: { pauses: {}, checkpointer: { deleteThread: () => Promise.resolve() } },
        container: { get: () => ({ markOwnerCompleted: () => Promise.resolve() }) },
        config: { name: "w" },
        turns: { forgetStatusHistory: () => Promise.resolve() },
        steering: { leases: { pendingSteerOf: () => Promise.resolve(undefined) } },
      },
      trees: { deleteAllInTree: () => Promise.resolve() },
      clock: { now: () => new Date(0) },
    } as never;

    await forgetTree(parts, STATE);
    await forgetTree(parts, STATE, "boom");
    await forgetTree(parts, STATE, END.cause);

    const causes = mocks.closeTreePauses.mock.calls.map((call) => (call as unknown[])[2]);
    expect(causes).toEqual([
      { cause: new Error("the tree finished") },
      { cause: new Error("boom") },
      { cause: END.cause },
    ]);
  });

  const LIVE = new AbortController().signal;

  it("a pass ended: its bodies awaited, its undo mirror forgotten — none without compensation", async () => {
    const stepsClosed = vi.fn(() => Promise.resolve([]));
    const forget = vi.fn();

    await passEnded(
      { stepsClosed, stopReason: undefined, interruption: LIVE },
      { stepEntries: undefined, compensation: undefined },
      STATE,
    );
    await passEnded(
      { stepsClosed, stopReason: undefined, interruption: LIVE },
      { stepEntries: undefined, compensation: { registry: { forget } } } as never,
      STATE,
    );

    expect(stepsClosed).toHaveBeenCalledTimes(2);
    expect(forget).toHaveBeenCalledWith({ tenantId: "acme", rootExecutionId: "root-1" });
  });

  it("passes cleanup args and combined lost signal, leaves lease to expire on open steps, and honours keepEntries", async () => {
    mocks.cleanupsRan.mockClear();
    const liveCtrl = new AbortController();
    const leaseCtrl = new AbortController();
    const leaveToExpire = vi.fn();
    const forget = vi.fn();
    const stepEntries = { entries: true } as never;
    const clock = { now: () => new Date(0) } as never;
    const bound = { until: 1 } as never;

    await passEnded(
      {
        stepsClosed: () => Promise.resolve([]),
        stopReason: undefined,
        interruption: liveCtrl.signal,
      },
      {
        stepEntries,
        compensation: { interruptTimeout: 500, registry: { forget } },
        clock,
      } as never,
      STATE,
      { signal: leaseCtrl.signal, leaveToExpire },
      true,
      bound,
    );
    expect(mocks.cleanupsRan).toHaveBeenCalledOnce();
    const callArgs = (mocks.cleanupsRan.mock.calls[0] as unknown[])[0] as {
      tree: unknown;
      stepEntries: unknown;
      timeout: unknown;
      clock: unknown;
      bound: unknown;
      lost: AbortSignal;
    };
    expect(callArgs.tree).toEqual({ tenantId: "acme", rootExecutionId: "root-1" });
    expect(callArgs.stepEntries).toBe(stepEntries);
    expect(callArgs.timeout).toBe(500);
    expect(callArgs.clock).toBe(clock);
    expect(callArgs.bound).toBe(bound);
    expect(callArgs.lost.aborted).toBe(false);
    leaseCtrl.abort();
    expect(callArgs.lost.aborted).toBe(true);
    expect(forget).not.toHaveBeenCalled();

    const openStep = [{}] as never;
    // open steps without lease do not throw and still forget; with lease leaveToExpire uses stopReason or fallback message
    await passEnded(
      {
        stepsClosed: () => Promise.resolve(openStep),
        stopReason: undefined,
        interruption: liveCtrl.signal,
      },
      { stepEntries, compensation: { registry: { forget } }, clock } as never,
      STATE,
    );
    expect(leaveToExpire).not.toHaveBeenCalled();
    forget.mockClear();

    await passEnded(
      {
        stepsClosed: () => Promise.resolve(openStep),
        stopReason: undefined,
        interruption: liveCtrl.signal,
      },
      { stepEntries, compensation: { registry: { forget } }, clock } as never,
      STATE,
      { signal: new AbortController().signal, leaveToExpire },
    );
    expect(leaveToExpire).toHaveBeenLastCalledWith(new Error("step still running at shutdown"));

    const stopReason = new Error("graceful stop");
    await passEnded(
      { stepsClosed: () => Promise.resolve(openStep), stopReason, interruption: liveCtrl.signal },
      { stepEntries, compensation: { registry: { forget } }, clock } as never,
      STATE,
      { signal: new AbortController().signal, leaveToExpire },
    );
    expect(leaveToExpire).toHaveBeenLastCalledWith(stopReason);
    expect(forget).not.toHaveBeenCalled();
  });
});
