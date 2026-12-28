/**
 * #1850 / #1878 (unwind-root shard): unit tests for `begun-parts.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  endBegunChildParts,
  entriesOfTree,
  partsEndedAtTake,
  partsOfStopped,
} from "../../../src/app/compensation/begun-parts.js";
import type { AppDeps } from "../../../src/app/app-deps.js";
import type { TreeUnwindCall } from "../../../src/app/compensation/tree-undo-sites.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationReason,
  CompensationStatus,
} from "../../../src/flow/compensation.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import {
  UndoScope,
  UndoState,
  type TreeUndoMark,
} from "../../../src/infrastructure/execution-undo.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  unwound: vi.fn(),
  finished: vi.fn(),
  partMarkOf: vi.fn(),
  settledChildrenOf: vi.fn(),
  assertNoneLost: vi.fn(),
  checkpointOf: vi.fn(),
  treeSitesOf: vi.fn(),
  canUnwind: vi.fn(),
  markUndone: vi.fn(),
  withUndoneMarks: vi.fn(),
}));

vi.mock("../../../src/flow/runtime/compensation/unwind.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/flow/runtime/compensation/unwind.js")>()),
  unwound: mocks.unwound,
}));
vi.mock("../../../src/flow/runtime/compensation/begun-undo.js", () => ({
  finished: mocks.finished,
}));
vi.mock("../../../src/flow/runtime/compensation/undo-names.js", () => ({
  partMarkOf: mocks.partMarkOf,
}));
vi.mock("../../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: mocks.settledChildrenOf,
}));
vi.mock("../../../src/app/compensation/root-losses.js", () => ({
  assertNoneLost: mocks.assertNoneLost,
}));
vi.mock("../../../src/app/compensation/tree-unwind-state.js", () => ({
  canUnwind: mocks.canUnwind,
  checkpointOf: mocks.checkpointOf,
  marksOf: () => ({ trees: {}, tree: TREE }),
  treeSitesOf: mocks.treeSitesOf,
}));
vi.mock("../../../src/flow/runtime/compensation/unwinding-marks.js", () => ({
  markUndone: mocks.markUndone,
  withUndoneMarks: mocks.withUndoneMarks,
}));

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function depsOf(
  options: { compensation?: boolean; clock?: VirtualClock | undefined; timeout?: number } = {},
) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const registry = new CompensationRegistry();
  const warn = vi.fn();
  const compensation: Partial<NonNullable<AppDeps["compensation"]>> = {
    trees,
    registry,
    timeout: (options.timeout ?? seconds(5)) as NonNullable<AppDeps["compensation"]>["timeout"],
  };
  const deps: Partial<AppDeps> = {
    config: { name: "wf", version: "2.0.0" } as AppDeps["config"],
    log: { warn } as never,
    clock: "clock" in options ? options.clock : new VirtualClock(),
    compensation:
      options.compensation === false ? undefined : (compensation as AppDeps["compensation"]),
    remoteChildren: {} as AppDeps["remoteChildren"],
    stepEntries: undefined,
  };
  return { deps: deps as AppDeps, trees, registry, warn };
}

function undoMark(overrides: Partial<TreeUndoMark> = {}): TreeUndoMark {
  return {
    undoId: "u-1",
    scope: UndoScope.Part,
    state: UndoState.Begun,
    ...overrides,
  };
}

function callOf(
  undoMarksOf?: () => Promise<
    { isHeldStop?: boolean; undos?: readonly TreeUndoMark[] } | undefined
  >,
  takeover?: { counted: ReturnType<typeof vi.fn> },
): TreeUnwindCall<unknown> {
  return {
    cause: undefined,
    signal: new AbortController().signal,
    lease: { undoMarksOf } as never,
    takeover,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canUnwind.mockReturnValue(true);
  mocks.checkpointOf.mockResolvedValue({ entries: [], namespaces: new Map(), children: new Map() });
  mocks.withUndoneMarks.mockImplementation((_m: unknown, entries: readonly unknown[]) =>
    Promise.resolve(entries),
  );
  mocks.settledChildrenOf.mockResolvedValue([]);
  mocks.assertNoneLost.mockResolvedValue(undefined);
  mocks.finished.mockResolvedValue(undefined);
  mocks.treeSitesOf.mockResolvedValue({
    sites: { deps: {}, state: STATE, namespaces: new Map(), children: new Map() },
    record: vi.fn().mockResolvedValue(undefined),
    tally: vi.fn((u: readonly unknown[]) => u),
  });
  mocks.unwound.mockResolvedValue({ closed: [], usage: [], failures: [] });
});

describe("entriesOfTree", () => {
  it("merges checkpoint entries and mirrored registry entries, then applies undone marks", async () => {
    const { deps, registry } = depsOf();
    const fromCkpt = entryOf("a");
    const fromReg = entryOf("b");
    registry.write(TREE, [fromReg]);
    mocks.checkpointOf.mockResolvedValue({ entries: [fromCkpt] });

    const out = await entriesOfTree(deps, STATE);

    expect(out.entries).toEqual([fromCkpt, fromReg]);
    expect(mocks.withUndoneMarks).toHaveBeenCalledOnce();
  });

  it("returns checkpoint entries when compensation is absent", async () => {
    const { deps } = depsOf({ compensation: false });
    const fromCkpt = entryOf("a");
    mocks.checkpointOf.mockResolvedValue({ entries: [fromCkpt] });

    const out = await entriesOfTree(deps, STATE);
    expect(out.entries).toEqual([fromCkpt]);
  });
});

describe("partsOfStopped", () => {
  it("returns empty when canUnwind is false or heldStop is true before or after settling", async () => {
    const { deps } = depsOf();
    mocks.canUnwind.mockReturnValue(false);
    expect(await partsOfStopped(deps, STATE, callOf())).toEqual([]);

    mocks.canUnwind.mockReturnValue(true);
    const heldBefore = vi.fn().mockResolvedValue({ isHeldStop: true });
    expect(await partsOfStopped(deps, STATE, callOf(heldBefore))).toEqual([]);
    expect(mocks.settledChildrenOf).not.toHaveBeenCalled();

    const heldAfter = vi
      .fn()
      .mockResolvedValueOnce({ isHeldStop: false })
      .mockResolvedValueOnce({ isHeldStop: true, undos: [undoMark()] });
    expect(await partsOfStopped(deps, STATE, callOf(heldAfter))).toEqual([]);
    expect(mocks.settledChildrenOf).toHaveBeenCalledOnce();
    expect(mocks.partMarkOf).not.toHaveBeenCalled();
    expect(mocks.assertNoneLost).not.toHaveBeenCalled();

    const notHeldAfter = vi
      .fn()
      .mockResolvedValueOnce({ isHeldStop: false })
      .mockResolvedValueOnce({ isHeldStop: false, undos: [undoMark({ undoId: "u-after" })] });
    mocks.partMarkOf.mockResolvedValueOnce(undefined);
    expect(await partsOfStopped(deps, STATE, callOf(notHeldAfter))).toEqual([]);
    expect(mocks.partMarkOf).toHaveBeenCalledWith(deps.compensation?.trees, TREE, "u-after");
    expect(mocks.assertNoneLost).toHaveBeenCalledOnce();
  });

  it("returns empty when there are no part undos while still asserting none lost", async () => {
    const { deps } = depsOf();
    const unknown = [{ name: "lost" }];
    mocks.settledChildrenOf.mockResolvedValue(unknown);
    mocks.checkpointOf.mockResolvedValue({ entries: [entryOf("k1")] });
    mocks.partMarkOf.mockResolvedValue({
      entries: ["k1"],
      reason: CompensationReason.ExecutionFailed,
      failure: new Error("boom"),
      leaseExecutionId: "root-1",
    });
    const marksFn = vi.fn().mockResolvedValue({
      undos: [undoMark({ scope: UndoScope.Tree })],
    });

    const records = await partsOfStopped(deps, STATE, callOf(marksFn));

    expect(records).toEqual([]);
    expect(mocks.unwound).not.toHaveBeenCalled();
    expect(mocks.checkpointOf).not.toHaveBeenCalled();
    expect(mocks.assertNoneLost).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ tree: TREE }),
      unknown,
    );

    const undefMarks = await partsOfStopped(
      deps,
      STATE,
      callOf(vi.fn().mockResolvedValue(undefined)),
    );
    expect(undefMarks).toEqual([]);

    mocks.checkpointOf.mockClear();
    expect(await partsOfStopped(deps, STATE, callOf(undefined))).toEqual([]);
    expect(mocks.checkpointOf).not.toHaveBeenCalled();
  });

  it("uses COMPENSATION_TIMEOUT and skips registry/trees safely when deps.compensation is absent", async () => {
    const { deps } = depsOf({ compensation: false, clock: undefined });
    const e1 = entryOf("k1");
    mocks.checkpointOf.mockResolvedValue({ entries: [e1] });
    mocks.partMarkOf.mockResolvedValue({
      entries: ["k1"],
      reason: CompensationReason.ExecutionFailed,
      failure: new Error("boom"),
      leaseExecutionId: "root-1",
    });
    const marksFn = vi.fn().mockResolvedValue({
      undos: [undoMark({ undoId: "u-1", state: UndoState.Begun })],
    });
    await partsOfStopped(deps, STATE, callOf(marksFn));
    expect(mocks.partMarkOf).toHaveBeenCalledWith(undefined, TREE, "u-1");
    expect((mocks.unwound.mock.calls[0]?.[0] as { timeout: number }).timeout).toBe(
      COMPENSATION_TIMEOUT,
    );
  });

  it("finishes begun parts, uses systemClock/default timeout fallback, and returns records for their keys", async () => {
    const { deps, warn } = depsOf({ clock: undefined });
    (deps.compensation as { timeout?: number }).timeout = undefined;
    const e1 = entryOf("k1");
    const e2 = closedOf(entryOf("k2"));
    const e3 = closedOf(entryOf("k3"));
    const closed1 = closedOf(e1);
    mocks.checkpointOf.mockResolvedValue({ entries: [e1, e2, e3] });
    const record = vi.fn().mockResolvedValue(undefined);
    mocks.treeSitesOf.mockResolvedValue({
      sites: { state: STATE },
      record,
      tally: (u: unknown) => u,
    });
    mocks.partMarkOf.mockImplementation((_t: unknown, _tr: unknown, id: string) =>
      Promise.resolve(
        id === "u-1"
          ? {
              entries: ["k1"],
              reason: CompensationReason.ExecutionFailed,
              failure: new Error("boom"),
              leaseExecutionId: "root-1",
            }
          : id === "u-done"
            ? {
                entries: ["k2"],
                reason: CompensationReason.ExecutionFailed,
                failure: new Error("should-not-run"),
                leaseExecutionId: "root-1",
              }
            : undefined,
      ),
    );
    mocks.unwound.mockResolvedValue({ closed: [closed1], usage: [{ costUsd: 1 }], failures: [] });
    const marksFn = vi.fn().mockResolvedValue({
      undos: [
        undoMark({ undoId: "u-1", state: UndoState.Begun }),
        undoMark({ undoId: "u-done", state: UndoState.Finished }),
        undoMark({ undoId: "u-missing", state: UndoState.Begun }),
      ],
    });

    const records = await partsOfStopped(deps, STATE, callOf(marksFn));
    expect(mocks.unwound).toHaveBeenCalledOnce();

    const arg = mocks.unwound.mock.calls[0]?.[0] as {
      covers: (e: typeof e1) => boolean;
      runs: () => boolean;
      known: (typeof e1)[];
      clock: unknown;
      timeout: number;
      isSealing: boolean;
    };
    expect(arg.covers(e1)).toBe(true);
    expect(arg.covers(e2)).toBe(false);
    expect(arg.runs()).toBe(false);
    expect(arg.known).toEqual([e1]);
    expect(arg.clock).toBe(systemClock);
    expect(arg.timeout).toBe(COMPENSATION_TIMEOUT);
    expect(arg.isSealing).toBe(false);
    expect(record).toHaveBeenCalledWith([{ costUsd: 1 }]);
    expect(mocks.finished).toHaveBeenCalledOnce();
    expect(records.map((r) => r.compensated.idempotencyKey)).toEqual(["k1", "k2"]);
    expect(warn).toHaveBeenCalledWith(
      "compensation.part-unreadable",
      expect.stringContaining("root-1"),
      { executionId: "root-1", tenantId: "acme" },
    );
  });

  it("handles unreadable marks without throwing and omits them from returned records", async () => {
    const { deps, warn } = depsOf();
    const e1 = entryOf("k1");
    mocks.checkpointOf.mockResolvedValue({ entries: [e1] });
    mocks.partMarkOf.mockResolvedValue(undefined);
    const marksFn = vi.fn().mockResolvedValue({
      undos: [undoMark({ undoId: "u-missing", state: UndoState.Begun })],
    });

    expect(await partsOfStopped(deps, STATE, callOf(marksFn))).toEqual([]);

    // endedWithoutPass -> undoneTreeEnd -> stoppedPartsOf forwards call.takeover to partsOfStopped
    const counted = vi.fn().mockResolvedValue(undefined);
    const callWithTakeover = { ...callOf(marksFn), takeover: { counted } };
    expect(await partsOfStopped(deps, STATE, callWithTakeover)).toEqual([]);
    expect(counted).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "compensation.part-unreadable",
      expect.stringContaining("root-1"),
      { executionId: "root-1", tenantId: "acme" },
    );
  });
});

describe("partsEndedAtTake and endBegunChildParts", () => {
  it("returns undefined when no part undos exist", async () => {
    const { deps } = depsOf();
    expect(
      await partsEndedAtTake(deps, STATE, callOf(vi.fn().mockResolvedValue(undefined))),
    ).toBeUndefined();
    expect(await partsEndedAtTake(deps, STATE, callOf(undefined))).toBeUndefined();
    expect(mocks.partMarkOf).not.toHaveBeenCalled();
  });

  it("does not call takeover.counted when only finished or unreadable parts exist, and returns undefined on success", async () => {
    const { deps } = depsOf();
    const e1 = entryOf("k1");
    mocks.checkpointOf.mockResolvedValue({ entries: [e1] });
    mocks.partMarkOf.mockImplementation((_t: unknown, _tr: unknown, id: string) =>
      Promise.resolve(
        id === "u-done"
          ? {
              entries: ["k1"],
              reason: CompensationReason.ExecutionFailed,
              failure: new Error("done"),
              leaseExecutionId: "root-1",
            }
          : undefined,
      ),
    );
    const counted = vi.fn().mockResolvedValue(undefined);
    const marksFn = vi.fn().mockResolvedValue({
      undos: [
        undoMark({ undoId: "u-done", state: UndoState.Finished }),
        undoMark({ undoId: "u-unreadable", state: UndoState.Begun }),
      ],
    });
    expect(await partsEndedAtTake(deps, STATE, callOf(marksFn, { counted }))).toBeUndefined();
    expect(counted).not.toHaveBeenCalled();

    mocks.partMarkOf.mockResolvedValueOnce({
      entries: ["k1"],
      reason: CompensationReason.ExecutionFailed,
      failure: new Error("ok"),
      leaseExecutionId: "root-1",
    });
    mocks.unwound.mockResolvedValueOnce({ closed: [closedOf(e1)], usage: [], failures: [] });
    const okMarks = vi.fn().mockResolvedValue({ undos: [undoMark({ undoId: "u-ok" })] });
    expect(await partsEndedAtTake(deps, STATE, callOf(okMarks))).toBeUndefined();
  });

  it("only ends parts whose leaseExecutionId matches, counts entries with takeover, and returns CompensationFailed on failure", async () => {
    const { deps } = depsOf();
    const eOk = entryOf("k-ok");
    const e1 = entryOf("k1");
    const e2 = entryOf("k2");
    const eFin = entryOf("k-fin");
    mocks.checkpointOf.mockResolvedValue({ entries: [eOk, e1, e2, eFin] });
    const okCause = new Error("ok-cause");
    const cause = new Error("original");
    const failureRec = closedOf(e1, CompensationStatus.Failed).undo;
    mocks.partMarkOf.mockImplementation((_t: unknown, _tr: unknown, id: string) => {
      if (id === "u-ok")
        return Promise.resolve({
          entries: ["k-ok"],
          reason: CompensationReason.ExecutionFailed,
          failure: okCause,
          leaseExecutionId: "root-1",
        });
      if (id === "u-own")
        return Promise.resolve({
          entries: ["k1"],
          reason: CompensationReason.ExecutionFailed,
          failure: cause,
          leaseExecutionId: "root-1",
        });
      if (id === "u-fin")
        return Promise.resolve({
          entries: ["k-fin"],
          reason: CompensationReason.ExecutionFailed,
          failure: cause,
          leaseExecutionId: "root-1",
        });
      if (id === "u-miss") return Promise.resolve(undefined);
      return Promise.resolve({
        entries: ["k2"],
        reason: CompensationReason.ExecutionFailed,
        failure: cause,
        leaseExecutionId: "other-child",
      });
    });
    mocks.unwound.mockImplementation((site: { known: readonly (typeof e1)[] }) =>
      Promise.resolve({
        closed: [],
        usage: [],
        failures: site.known.some((entry) => entry.key === "k1") ? [failureRec] : [],
      }),
    );
    const counted = vi.fn().mockResolvedValue(undefined);
    const marksFn = vi.fn().mockResolvedValue({
      undos: [
        undoMark({ undoId: "u-ok", state: UndoState.Begun }),
        undoMark({ undoId: "u-own", state: UndoState.Begun }),
        undoMark({ undoId: "u-fin", state: UndoState.Finished }),
        undoMark({ undoId: "u-miss", state: UndoState.Begun }),
        undoMark({ undoId: "u-other", state: UndoState.Begun }),
      ],
    });

    const failed = await partsEndedAtTake(deps, STATE, callOf(marksFn, { counted }));

    expect(counted).toHaveBeenCalledWith([eOk, e1]);
    expect(mocks.finished).toHaveBeenCalledOnce();
    expect(failed?.error).toBeInstanceOf(ExecutionError.CompensationFailed);
    expect(failed?.error.cause).toBe(cause);
    expect([...(failed?.keys ?? [])]).toEqual(["k1"]);
    expect(failed?.records).toEqual([failureRec]);
  });

  it("endBegunChildParts skips when no undos exist and throws when child part undo fails", async () => {
    const { deps } = depsOf();
    const row = { tenantId: "acme", rootExecutionId: "root-1", executionId: "child-1" };
    await expect(
      endBegunChildParts(deps, row, "t-1", {} as never, new AbortController().signal),
    ).resolves.toBeUndefined();
    await expect(
      endBegunChildParts(
        deps,
        row,
        "t-1",
        { undoMarksOf: vi.fn().mockResolvedValue(undefined) } as never,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    const undoMarksOfEmpty = vi.fn().mockResolvedValue({ undos: [] });
    await expect(
      endBegunChildParts(
        deps,
        row,
        "t-1",
        { undoMarksOf: undoMarksOfEmpty } as never,
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(undoMarksOfEmpty).toHaveBeenCalledOnce();
    expect(mocks.partMarkOf).not.toHaveBeenCalled();

    const e1 = entryOf("k1");
    mocks.checkpointOf.mockResolvedValue({ entries: [e1] });
    mocks.partMarkOf.mockResolvedValue({
      entries: ["k1"],
      reason: CompensationReason.ExecutionFailed,
      failure: new Error("child-ok"),
      leaseExecutionId: "child-1",
    });
    mocks.unwound.mockResolvedValueOnce({ closed: [closedOf(e1)], usage: [], failures: [] });
    const undoMarksOfChild = vi.fn().mockResolvedValue({ undos: [undoMark({ undoId: "u-c" })] });
    const hasLease = { undoMarksOf: undoMarksOfChild } as never;
    await expect(
      endBegunChildParts(deps, row, "t-1", hasLease, new AbortController().signal),
    ).resolves.toBeUndefined();
    expect(undoMarksOfChild).toHaveBeenCalledTimes(2);
    expect(mocks.checkpointOf).toHaveBeenCalledWith(deps, {
      tenantId: "acme",
      threadId: "t-1",
      runId: "root-1",
      startedVersion: "2.0.0",
    });

    const failureRec = closedOf(e1, CompensationStatus.Failed).undo;
    mocks.unwound.mockResolvedValue({ closed: [], usage: [], failures: [failureRec] });

    await expect(
      endBegunChildParts(deps, row, "t-1", hasLease, new AbortController().signal),
    ).rejects.toBeInstanceOf(ExecutionError.CompensationFailed);
  });
});
