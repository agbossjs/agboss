/**
 * #1356 (cancel shard) — a tree an operator's pause froze (#1341c), on its own: the pause's error and how its lease row reads, the
 * output of a tree parked, its root's record, a tree frozen at a take, the lease marks and what ends a tree at a take.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { leaseMarksOf } from "../../src/app/lease-marks.js";
import { ExecutionPausedError } from "../../src/app/lease-stopped.js";
import {
  assertNotExternallyPaused,
  frozenOutputOf,
  heldWhileFrozen,
  isExternallyPaused,
} from "../../src/app/external-pause.js";
import { parkedAtRest, parkedOutputOf, parkedRecord } from "../../src/app/parked-output.js";
import { pausedErrorOf, pausedTreeOf } from "../../src/app/paused-tree.js";
import { endedAtTakeOf } from "../../src/app/take-end.js";
import type * as CurrentOutput from "../../src/app/current-output.js";
import type { ExecutionLeases, HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { TreeMoveParts } from "../../src/app/tree-move-types.js";
import type { PausedExecutionOutput } from "../../src/app/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { asFixture } from "../helpers/as-fixture.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";

const mocks = vi.hoisted(() => ({
  checkpointOf: vi.fn(),
  currentOutputOf: vi.fn(),
  endedAtTake: vi.fn(),
  endedUnwindingAtTake: vi.fn(),
  isUnwinding: vi.fn(),
}));
vi.mock("../../src/app/cancelled-output.js", () => ({
  checkpointOf: (...args: unknown[]) => mocks.checkpointOf(...args) as unknown,
}));
vi.mock("../../src/app/current-output.js", async (actual) => ({
  ...(await actual<typeof CurrentOutput>()),
  currentOutputOf: (...args: unknown[]) => mocks.currentOutputOf(...args) as unknown,
}));
vi.mock("../../src/app/cancel-requests.js", () => ({
  endedAtTake: (...args: unknown[]) => mocks.endedAtTake(...args) as unknown,
}));
vi.mock("../../src/app/unwinding-takeover.js", () => ({
  endedUnwindingAtTake: (...args: unknown[]) => mocks.endedUnwindingAtTake(...args) as unknown,
}));
vi.mock("../../src/flow/runtime/compensation/unwinding-marks.js", () => ({
  isUnwinding: (...args: unknown[]) => mocks.isUnwinding(...args) as unknown,
}));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

const TREE = { tenantId: "acme", rootExecutionId: "run-1" };
const STATE = { runId: "run-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };

describe("#1356: the pause of a tree as its lease row holds it", () => {
  it("is an error that says the thread was paused, with the reason only when there is one", () => {
    const bare = pausedErrorOf("thread-1");
    expect(bare).toBeInstanceOf(ExecutionPausedError);
    expect(bare.message).toBe('thread "thread-1" was paused');
    expect(bare.details).toBeUndefined();
    expect(pausedErrorOf("thread-1", "why").details).toStrictEqual({ reason: "why" });
  });

  it("is its mode and error, none for a tree not paused, with no reader, or a store that fails", async () => {
    const leases = (pauseOf: () => Promise<unknown>) => ({ pauseOf }) as never;
    const found = await pausedTreeOf(
      leases(() => Promise.resolve({ pause: { mode: InterruptMode.AfterStep, reason: "r" } })),
      TREE,
      "thread-1",
    );
    expect(found?.mode).toBe("after-step");
    expect(found?.error.message).toBe('thread "thread-1" was paused');
    expect(found?.error.details).toStrictEqual({ reason: "r" });
    expect(
      await pausedTreeOf(
        leases(() => Promise.resolve({})),
        TREE,
        "thread-1",
      ),
    ).toBeUndefined();
    expect(await pausedTreeOf(undefined, TREE, "thread-1")).toBeUndefined();
    expect(
      await pausedTreeOf(
        leases(() => Promise.reject(new Error("down"))),
        TREE,
        "thread-1",
      ),
    ).toBeUndefined();
  });
});

describe("#1356: the output of a tree parked", () => {
  const values = {
    path: ["a", "b"],
    usage: [],
    launches: [{ name: "l" }],
    children: [{ executionId: undefined, children: [] }],
    handledErrors: [{ node: "n" }],
    compensations: [{ undo: [{ action: "undo-1" }] }],
    toolCalls: [{ name: "t" }],
  };
  const deps = (tracing?: unknown) => ({ config: { name: "bundle-a" }, tracing }) as never;

  it("is Paused and externally paused with the checkpoint's facts, the reason of its cause and no pending pause", async () => {
    mocks.checkpointOf.mockResolvedValue(values);
    const output = await parkedOutputOf(
      deps(),
      STATE,
      new ExecutionCancelledError({ details: { reason: "why" } }),
    );
    expect(output).toMatchObject({
      status: "paused",
      isExternallyPaused: true,
      reason: "why",
      threadId: "thread-1",
      tenantId: "acme",
      executionId: "run-1",
      path: ["a", "b"],
      launches: [{ name: "l" }],
      handledErrors: [{ node: "n" }],
      compensations: [{ action: "undo-1" }],
      toolCalls: [{ name: "t" }],
      pending: [],
    });
    // a child with no pause of its own has none from the tree
    expect(output.children).toStrictEqual([{ executionId: undefined, children: [], pauses: [] }]);
    expect(output).not.toHaveProperty("traceUrl");
    expect(output.spend).toBeDefined();
  });

  it("has no reason when its cause has none, and the trace link when the tracing gives one", async () => {
    mocks.checkpointOf.mockResolvedValue(values);
    const traceUrl = vi.fn(() => "https://trace/1");
    const output = await parkedOutputOf(deps({ traceUrl }), STATE, new Error("plain"));
    expect(Object.hasOwn(output, "reason")).toBe(false);
    expect(output).toHaveProperty("traceUrl", "https://trace/1");
    expect(traceUrl).toHaveBeenCalledWith({
      workflow: "bundle-a",
      threadId: "thread-1",
      tenantId: "acme",
      runId: "run-1",
    });
  });
});

describe("#1356: the root's record at the park", () => {
  const record = { id: "turn-1", threadId: "thread-1", status: "running", costUsd: 1 };
  const partsOf = (found: unknown) => {
    const turns = {
      findByTenantIdAndRunId: vi.fn(() => Promise.resolve(found)),
      completeIfStatus: vi.fn((_id: string, _from: string, _next: unknown, _row?: unknown) =>
        Promise.resolve(true),
      ),
    };
    return { parts: { deps: { turns } } as never, turns };
  };
  const result = (over: Record<string, unknown> = {}) =>
    ({ isExternallyPaused: true, pending: [], ...over }) as never;

  it("goes running to paused as ExternallyPaused, with the reason and the lease token when there are ones", async () => {
    const { parts, turns } = partsOf(record);
    await parkedRecord(parts, STATE, result({ reason: "why" }), { token: 5 });
    expect(turns.findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "run-1");
    expect(turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "running",
      { ...record, status: "paused" },
      { toStatus: "externally-paused", trigger: "pause", reason: "why", leaseToken: 5 },
    );
  });

  it("carries neither a reason nor a token when it has none", async () => {
    const { parts, turns } = partsOf(record);
    await parkedRecord(parts, STATE, result(), { token: undefined });
    expect(turns.completeIfStatus.mock.calls[0]?.[3]).toStrictEqual({
      toStatus: "externally-paused",
      trigger: "pause",
    });
  });

  it("goes paused to paused as DualPaused when a business pause is open", async () => {
    const { parts, turns } = partsOf({ ...record, status: "paused" });
    await parkedRecord(parts, STATE, result({ pending: [{}] }), { token: 5 });
    expect(turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "paused",
      expect.objectContaining({ status: "paused" }),
      expect.objectContaining({ toStatus: "dual-paused" }),
    );
  });

  it("leaves a record of another thread, or none, alone", async () => {
    const other = partsOf({ ...record, threadId: "thread-2" });
    await parkedRecord(other.parts, STATE, result(), { token: undefined });
    expect(other.turns.completeIfStatus).not.toHaveBeenCalled();
    const none = partsOf(undefined);
    await parkedRecord(none.parts, STATE, result(), { token: undefined });
    expect(none.turns.completeIfStatus).not.toHaveBeenCalled();
  });
});

describe("#1356: a pass that returned paused, looked at again under the lease", () => {
  const record = { id: "turn-1", threadId: "thread-1", status: "running" };
  const partsOf = (pause: unknown) => {
    const turns = {
      findByTenantIdAndRunId: vi.fn(() => Promise.resolve(record)),
      completeIfStatus: vi.fn(() => Promise.resolve(true)),
    };
    const leases = { pauseOf: vi.fn(() => Promise.resolve({ pause })) };
    return { parts: { deps: { turns }, leases } as never, turns, leases };
  };

  it("is none for a rest nobody froze, and records nothing", async () => {
    const { parts, turns, leases } = partsOf(undefined);
    expect(
      await parkedAtRest(parts, STATE, { isExternallyPaused: false, pending: [{}] } as never, {
        token: undefined,
      }),
    ).toBeUndefined();
    expect(leases.pauseOf).toHaveBeenCalledWith(TREE);
    expect(turns.completeIfStatus).not.toHaveBeenCalled();
  });

  it("is lost when a pass met a pause that is not there any more", async () => {
    const { parts } = partsOf(undefined);
    await expect(
      parkedAtRest(parts, STATE, { isExternallyPaused: true, pending: [] } as never, {
        token: undefined,
      }),
    ).rejects.toBeInstanceOf(ExecutionLeaseLostError);
    await expect(
      parkedAtRest(parts, STATE, { isExternallyPaused: true, pending: [] } as never, {
        token: undefined,
      }),
    ).rejects.toMatchObject({ rootExecutionId: "run-1" });
  });

  it("parks a pass that met its pause, with the pass's reason before the mark's", async () => {
    const { parts, turns } = partsOf({ mode: "after-step", reason: "mark" });
    const result = { isExternallyPaused: true, reason: "pass", pending: [] } as never;
    const parked = await parkedAtRest(parts, STATE, result, { token: 2 });
    expect(parked).toMatchObject({ isExternallyPaused: true, reason: "pass" });
    expect(turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "running",
      expect.anything(),
      expect.objectContaining({ toStatus: "externally-paused", reason: "pass", leaseToken: 2 }),
    );
  });

  it("parks a rest the lease row froze: the mark's reason, the output now externally paused", async () => {
    const { parts, turns } = partsOf({ mode: "after-step", reason: "mark" });
    const parked = await parkedAtRest(
      parts,
      STATE,
      { isExternallyPaused: false, pending: [{}] } as never,
      { token: undefined },
    );
    expect(parked).toMatchObject({ isExternallyPaused: true, reason: "mark" });
    expect(turns.completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "paused",
      expect.anything(),
      expect.objectContaining({ toStatus: "dual-paused", reason: "mark" }),
    );
  });

  it("has no reason when neither the pass nor the mark gave one", async () => {
    const { parts } = partsOf({ mode: "after-step" });
    const parked = await parkedAtRest(
      parts,
      STATE,
      { isExternallyPaused: true, pending: [] } as never,
      { token: undefined },
    );
    expect(Object.hasOwn(parked ?? {}, "reason")).toBe(false);
  });
});

describe("#1356: a tree frozen from outside", () => {
  const partsOf = (options: { frozen: boolean; record?: unknown; completeFails?: boolean }) => {
    const turns = {
      findByTenantIdAndRunId: vi.fn(() => Promise.resolve(options.record)),
      completeIfStatus: vi.fn(() =>
        options.completeFails === true ? Promise.reject(new Error("down")) : Promise.resolve(true),
      ),
    };
    const leases = {
      pauseOf: vi.fn(() => Promise.resolve(options.frozen ? { pause: { mode: "immediate" } } : {})),
    };
    const lease = { release: vi.fn(() => Promise.resolve()) };
    return {
      parts: { deps: { turns }, leases, paused: "paused" } as never,
      turns,
      leases: leases as never,
      lease,
    };
  };

  it("is read from the lease row's pause", async () => {
    expect(await isExternallyPaused(partsOf({ frozen: true }).leases, TREE)).toBe(true);
    expect(await isExternallyPaused(partsOf({ frozen: false }).leases, TREE)).toBe(false);
  });

  it("refuses an answer with ExternallyPaused when it is, and lets it pass when it is not or no lease store is there", async () => {
    const error = await assertNotExternallyPaused(partsOf({ frozen: true }).leases, TREE).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ExecutionError.ExternallyPaused);
    expect((error as Error).message).toBe(
      "the execution is paused from outside (app.pause): app.unpause(threadId) first, then answer its pause again",
    );
    await expect(
      assertNotExternallyPaused(partsOf({ frozen: false }).leases, TREE),
    ).resolves.toBeUndefined();
    await expect(assertNotExternallyPaused(undefined, TREE)).resolves.toBeUndefined();
  });

  it("holds a take that is not frozen for nothing: false, the lease is the caller's", async () => {
    const { parts, turns, lease } = partsOf({ frozen: false, record: { id: "turn-1" } });
    expect(await heldWhileFrozen(parts, STATE, lease as never)).toBe(false);
    expect(turns.completeIfStatus).not.toHaveBeenCalled();
    expect(lease.release).not.toHaveBeenCalled();
  });

  it("puts a running record back to paused and releases the lease: true", async () => {
    const record = { id: "turn-1", status: "running", costUsd: 2 };
    const { parts, turns, lease } = partsOf({ frozen: true, record });
    expect(await heldWhileFrozen(parts, STATE, lease as never)).toBe(true);
    expect(turns.findByTenantIdAndRunId).toHaveBeenCalledWith("acme", "run-1");
    expect(turns.completeIfStatus).toHaveBeenCalledWith("turn-1", "running", {
      ...record,
      status: "paused",
    });
    expect(lease.release).toHaveBeenCalledTimes(1);
  });

  it("releases the lease for a record that is gone, and when the write fails", async () => {
    const gone = partsOf({ frozen: true, record: undefined });
    expect(await heldWhileFrozen(gone.parts, STATE, gone.lease as never)).toBe(true);
    expect(gone.turns.completeIfStatus).not.toHaveBeenCalled();
    expect(gone.lease.release).toHaveBeenCalledTimes(1);
    const failing = partsOf({ frozen: true, record: { id: "turn-1" }, completeFails: true });
    await expect(heldWhileFrozen(failing.parts, STATE, failing.lease as never)).rejects.toThrow(
      "down",
    );
    expect(failing.lease.release).toHaveBeenCalledTimes(1);
  });

  it("rests with the tree's current output when frozen, none when not", async () => {
    mocks.currentOutputOf.mockResolvedValue("output");
    const frozen = partsOf({ frozen: true });
    expect(await frozenOutputOf(frozen.parts, STATE, frozen.lease as never)).toBe("output");
    expect(mocks.currentOutputOf).toHaveBeenCalledWith(
      (frozen.parts as { deps: unknown }).deps,
      "paused",
      STATE,
    );
    const free = partsOf({ frozen: false });
    expect(await frozenOutputOf(free.parts, STATE, free.lease as never)).toBeUndefined();
  });
});

describe("#1356: the marks of a lease row", () => {
  it("are the repository's, each asked with what the caller gave and answering what it answered", async () => {
    const repository = {
      requestCancel: vi.fn(() => Promise.resolve("a")),
      isCancelRequested: vi.fn(() => Promise.resolve("b")),
      requestStop: vi.fn(() => Promise.resolve("c")),
      stopOf: vi.fn(() => Promise.resolve("d")),
      markedOf: vi.fn(() => Promise.resolve("e")),
      requestPause: vi.fn(() => Promise.resolve("f")),
      unpause: vi.fn(() => Promise.resolve("g")),
      pauseOf: vi.fn(() => Promise.resolve("h")),
    };
    const marks = leaseMarksOf(repository as never);
    const row = { toStatus: "x" } as never;
    await marks.requestCancel(TREE, row);
    expect(await marks.isCancelRequested(TREE)).toBe("b");
    await marks.requestStop(TREE, InterruptMode.Immediate, row);
    expect(await marks.stopOf(TREE)).toBe("d");
    expect(await marks.markedOf(TREE)).toBe("e");
    await marks.requestPause(TREE, { mode: InterruptMode.AfterStep }, row);
    await marks.unpause(TREE, row);
    expect(await marks.pauseOf(TREE)).toBe("h");
    expect(repository.requestCancel).toHaveBeenCalledWith(TREE, row);
    expect(repository.isCancelRequested).toHaveBeenCalledWith(TREE);
    expect(repository.requestStop).toHaveBeenCalledWith(TREE, "immediate", row);
    expect(repository.stopOf).toHaveBeenCalledWith(TREE);
    expect(repository.markedOf).toHaveBeenCalledWith(TREE);
    expect(repository.requestPause).toHaveBeenCalledWith(TREE, { mode: "after-step" }, row);
    expect(repository.unpause).toHaveBeenCalledWith(TREE, row);
    expect(repository.pauseOf).toHaveBeenCalledWith(TREE);
  });
});

describe("#1356: what ends a tree at a lease take", () => {
  const parts = { trees: "trees", deps: "deps" } as never;
  const lease = { release: vi.fn() } as never;

  it("is the cancel or stop that ended it, before anything else is looked at", async () => {
    mocks.endedAtTake.mockResolvedValue("ended");
    expect(await endedAtTakeOf(parts, STATE, lease)).toBe("ended");
    expect(mocks.endedAtTake).toHaveBeenCalledWith(parts, STATE, lease, false);
    expect(mocks.isUnwinding).not.toHaveBeenCalled();
  });

  it("is the undo under way, finished, when there is one", async () => {
    mocks.isUnwinding.mockResolvedValue(true);
    mocks.endedUnwindingAtTake.mockResolvedValue("undone");
    expect(await endedAtTakeOf(parts, STATE, lease)).toBe("undone");
    expect(mocks.isUnwinding).toHaveBeenCalledWith("trees", TREE);
    expect(mocks.endedUnwindingAtTake).toHaveBeenCalledWith(parts, STATE, lease);
  });

  it("is the output a tree frozen from outside rests with, by default", async () => {
    mocks.isUnwinding.mockResolvedValue(false);
    mocks.currentOutputOf.mockResolvedValue("rest");
    const frozen = {
      trees: "trees",
      deps: { turns: { findByTenantIdAndRunId: () => Promise.resolve(undefined) } },
      paused: "paused",
      leases: { pauseOf: () => Promise.resolve({ pause: { mode: "immediate" } }) },
    } as never;
    const held = { release: vi.fn(() => Promise.resolve()) } as never;
    expect(await endedAtTakeOf(frozen, STATE, held)).toBe("rest");
    expect(mocks.endedUnwindingAtTake).not.toHaveBeenCalled();
  });

  it("is none for the take of an unpause, whose frozen tree is the very thing lifted", async () => {
    mocks.isUnwinding.mockResolvedValue(false);
    const frozen = {
      trees: "trees",
      leases: { pauseOf: () => Promise.resolve({ pause: { mode: "immediate" } }) },
    } as never;
    expect(await endedAtTakeOf(frozen, STATE, lease, true)).toBeUndefined();
  });
});

describe("#1458: a tree the framework holds, parked under the lease", () => {
  const record = { id: "turn-1", threadId: "thread-1", status: "running" };
  type Marks = Awaited<ReturnType<ExecutionLeases["pauseOf"]>>;
  const HOLD = { reason: HoldReason.NoCompatibleBuild, heldAt: 1, liftAt: null };

  const partsOf = (marks: Marks) => {
    const completeIfStatus = vi.fn((..._args: unknown[]) => Promise.resolve(true));
    const turns = {
      findByTenantIdAndRunId: vi.fn(() => Promise.resolve(record)),
      completeIfStatus,
    };
    const parts = asFixture<Pick<TreeMoveParts, "deps" | "leases">>({
      deps: { turns },
      leases: { pauseOf: () => Promise.resolve(marks) },
    });
    return { parts, completeIfStatus };
  };
  const result = (over: object = {}) =>
    asFixture<PausedExecutionOutput>({ isExternallyPaused: false, pending: [], ...over });
  const lease = asFixture<Pick<HeldExecutionLease, "token">>({ token: 4 });

  it("a record is parked as Held, by the Hold trigger, when the output says it is held", async () => {
    const { parts, completeIfStatus } = partsOf({});

    await parkedRecord(parts, STATE, result({ isHeld: true }), lease);

    expect(completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "running",
      { ...record, status: "paused" },
      { toStatus: "held", trigger: "hold", leaseToken: 4 },
    );
  });

  it("a record of a held output that has a business pause open is Held all the same, from running", async () => {
    const { parts, completeIfStatus } = partsOf({});

    await parkedRecord(parts, STATE, result({ isHeld: true, pending: [{}] }), lease);

    expect(completeIfStatus).toHaveBeenCalledWith(
      "turn-1",
      "paused",
      expect.anything(),
      expect.objectContaining({ toStatus: "held", trigger: "hold" }),
    );
  });

  it("a record of an output that is not held is never Held: the pause's trigger", async () => {
    const { parts, completeIfStatus } = partsOf({});

    await parkedRecord(parts, STATE, result({ isHeld: false }), lease);

    expect(completeIfStatus.mock.calls[0]?.[3]).toMatchObject({
      toStatus: "externally-paused",
      trigger: "pause",
    });
  });

  it.each([
    ["no pass that was held", { isHeld: undefined }, false],
    ["a pass that was held too", { isHeld: true }, false],
    ["an operator's pause beside it", { isHeld: false }, true],
  ])(
    "a hold of the lease row parks the tree as held whatever the pass says: %s",
    async (_label, over, isPaused) => {
      const marks = asFixture<Marks>({
        hold: HOLD,
        ...(isPaused ? { pause: { mode: InterruptMode.Immediate, reason: "ops" } } : {}),
      });
      const { parts, completeIfStatus } = partsOf(marks);
      const pass = result({ ...over, reason: "from the pass" });

      const parked = await parkedAtRest(parts, STATE, pass, lease);

      expect(parked).toEqual({
        ...pass,
        isExternallyPaused: isPaused,
        isHeld: true,
        holdReason: HoldReason.NoCompatibleBuild,
      });
      expect(completeIfStatus).toHaveBeenCalledTimes(1);
      expect(completeIfStatus.mock.calls[0]?.[3]).toMatchObject({
        toStatus: "held",
        trigger: "hold",
      });
    },
  );

  it("a pass that was held when the lease row holds nothing is lost: the tree is another holder's, nothing is parked", async () => {
    const { parts, completeIfStatus } = partsOf({});

    const lost = await parkedAtRest(parts, STATE, result({ isHeld: true }), lease).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(lost).toBeInstanceOf(ExecutionLeaseLostError);
    expect(lost).toMatchObject({ rootExecutionId: "run-1" });
    expect(completeIfStatus).not.toHaveBeenCalled();
  });

  it("a pass that was not held, with no hold on the lease row and no pause: nothing to park", async () => {
    const { parts, completeIfStatus } = partsOf({});

    expect(await parkedAtRest(parts, STATE, result({ isHeld: false }), lease)).toBeUndefined();
    expect(completeIfStatus).not.toHaveBeenCalled();
  });
});
