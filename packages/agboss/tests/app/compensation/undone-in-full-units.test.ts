/**
 * #1843 / #1872 (unwind-calls shard): unit tests for `undone-in-full.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  recordAtOnce,
  settleBeforeUnwind,
  undoneInFull,
  withPriorFailures,
  withoutAlreadyFailed,
  type TreeUndone,
} from "../../../src/app/compensation/undone-in-full.js";
import type { TreeUndoSites, TreeUnwound } from "../../../src/app/compensation/tree-undo-sites.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { CostSource, recordToolCost } from "../../../src/finops/usage.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { closedOf, entryOf } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  openedUndos: vi.fn(),
  meterOf: vi.fn(),
  cancelDeadlineOf: vi.fn(),
  settledChildrenOf: vi.fn(),
  assertNoneLost: vi.fn(),
  assertNoneOwed: vi.fn(),
  assertNoneUnknown: vi.fn(),
  carrySpend: vi.fn(),
}));

vi.mock("../../../src/app/compensation/owed-undos.js", () => ({
  openedUndos: mocks.openedUndos,
}));
vi.mock("../../../src/budgets/execution-budgets.js", () => ({
  meterOf: mocks.meterOf,
}));
vi.mock("../../../src/app/remote/children-spend-wait.js", () => ({
  cancelDeadlineOf: mocks.cancelDeadlineOf,
}));
vi.mock("../../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: mocks.settledChildrenOf,
  assertNoneUnknown: mocks.assertNoneUnknown,
}));
vi.mock("../../../src/app/compensation/root-losses.js", () => ({
  assertNoneLost: mocks.assertNoneLost,
  assertNoneOwed: mocks.assertNoneOwed,
}));
vi.mock("../../../src/flow/runtime/carried-spend.js", () => ({
  carrySpend: mocks.carrySpend,
}));

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };
const USAGE = recordToolCost("charge", 0.5);

function sitesOf(budgets?: object, checkpointBudgets?: readonly unknown[]) {
  const compensation: Partial<NonNullable<TreeUndoSites["deps"]["compensation"]>> = {
    trees: {} as never,
  };
  const deps: Partial<TreeUndoSites["deps"]> = {
    budgets: budgets as TreeUndoSites["deps"]["budgets"],
    compensation: compensation as TreeUndoSites["deps"]["compensation"],
    clock: new VirtualClock(),
    remoteChildren: {} as TreeUndoSites["deps"]["remoteChildren"],
  };
  const sites: Partial<TreeUndoSites> = {
    deps: deps as TreeUndoSites["deps"],
    state: STATE,
    checkpoint: (checkpointBudgets === undefined
      ? {}
      : { budgets: checkpointBudgets }) as TreeUndoSites["checkpoint"],
  };
  return sites as TreeUndoSites;
}

function undoneOf(overrides: Partial<TreeUndone> = {}): TreeUndone {
  return {
    closed: [],
    usage: [],
    failures: [],
    finish: () => Promise.resolve(),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openedUndos.mockResolvedValue({ entries: [], byHand: [], usage: [] });
  mocks.meterOf.mockReturnValue({ record: vi.fn().mockResolvedValue(undefined) });
  mocks.cancelDeadlineOf.mockResolvedValue(1234);
  mocks.settledChildrenOf.mockResolvedValue([]);
});

describe("recordAtOnce", () => {
  it("skips recording when budgets are absent and defaults missing checkpoint budgets to []", async () => {
    await recordAtOnce({} as never, {}, [USAGE]);
    expect(mocks.meterOf).not.toHaveBeenCalled();

    const record = vi.fn().mockResolvedValue(undefined);
    mocks.meterOf.mockReturnValue({ record });
    const budgets = { id: "b" };
    await recordAtOnce({ budgets } as never, {}, [USAGE]);
    expect(mocks.meterOf).toHaveBeenCalledWith(budgets, [], 0);
    expect(record).toHaveBeenCalledWith([USAGE]);
  });
});

describe("settleBeforeUnwind", () => {
  it("uses deadline 0 for a look and carries unknown spend when present", async () => {
    const unknownEntry = {
      caller: "child-still-running:far",
      model: "unknown",
      provider: "none",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      costSource: CostSource.Unknown,
    };
    mocks.settledChildrenOf.mockImplementation(
      (_rc: unknown, arg: { onStillRunning?: (r: readonly (typeof unknownEntry)[]) => void }) => {
        arg.onStillRunning?.([unknownEntry]);
        return Promise.resolve([{ name: "far" }]);
      },
    );
    const cause = new ExecutionCancelledError({ message: "stop" });
    const call = { cause, signal: new AbortController().signal, lease: {} as never, isLook: true };
    const { deps } = sitesOf();

    const res = await settleBeforeUnwind(deps, STATE, TREE, call);

    expect(mocks.cancelDeadlineOf).not.toHaveBeenCalled();
    expect(mocks.settledChildrenOf).toHaveBeenCalledWith(
      deps.remoteChildren,
      expect.objectContaining({ spendDeadlineAt: 0, isEvery: true, isCancelled: true }),
    );
    expect(mocks.carrySpend).toHaveBeenCalledWith(cause, [unknownEntry], expect.anything());
    expect(res).toEqual({
      unknown: [{ name: "far" }],
      extra: { unknownSpend: [unknownEntry] },
    });
  });

  it("queries cancelDeadlineOf when not a look and omits unknownSpend when empty", async () => {
    const cause = new Error("boom");
    const call = { cause, signal: new AbortController().signal, lease: {} as never };
    const { deps } = sitesOf();

    const res = await settleBeforeUnwind(deps, STATE, TREE, call);

    expect(mocks.cancelDeadlineOf).toHaveBeenCalledOnce();
    expect(mocks.settledChildrenOf).toHaveBeenCalledWith(
      deps.remoteChildren,
      expect.objectContaining({ spendDeadlineAt: 1234, isEvery: true, isCancelled: false }),
    );
    expect(mocks.carrySpend).not.toHaveBeenCalled();
    expect(res).toEqual({ unknown: [], extra: {} });
  });
});

describe("withoutAlreadyFailed and withPriorFailures", () => {
  it("filters out entries whose key is in skip", () => {
    const a = entryOf("a");
    const b = entryOf("b");
    expect(withoutAlreadyFailed([a, b], undefined)).toEqual([a, b]);
    expect(withoutAlreadyFailed([a, b], new Set(["a"]))).toEqual([b]);
  });

  it("prepends only missing prior failure records by idempotencyKey", () => {
    const recA = closedOf(entryOf("a")).undo;
    const recB = closedOf(entryOf("b")).undo;
    if (recA === undefined || recB === undefined) throw new Error("expected undo records");
    const base: TreeUnwound<Error> = { error: new Error("e"), compensations: [recA] };

    expect(withPriorFailures(base, undefined)).toBe(base);
    expect(withPriorFailures(base, [])).toBe(base);
    expect(withPriorFailures(base, [recA])).toBe(base);
    expect(withPriorFailures(base, [recA, recB])).toEqual({
      ...base,
      compensations: [recB, recA],
    });
  });
});

describe("undoneInFull", () => {
  it("for a non-cancel end asserts none lost and does not ask owedUndos", async () => {
    const sites = sitesOf();
    const call = {
      tree: TREE,
      cause: new Error("failed"),
      signal: new AbortController().signal,
      lease: {} as never,
    };
    const first = undoneOf({ closed: [closedOf(entryOf("a"))] });
    const undo = vi.fn().mockResolvedValue(first);

    const out = await undoneInFull(
      sites,
      call,
      { known: [entryOf("a")], mirrored: [], unknown: [{ name: "lost" }] },
      undo,
    );

    expect(out).toBe(first);
    expect(mocks.openedUndos).not.toHaveBeenCalled();
    expect(mocks.assertNoneLost).toHaveBeenCalledWith(sites.deps, call, [{ name: "lost" }]);
    expect(mocks.assertNoneOwed).not.toHaveBeenCalled();
    expect(mocks.assertNoneUnknown).toHaveBeenCalledWith([]);
  });

  it("returns first early when first.skipped is non-empty", async () => {
    const sites = sitesOf();
    const call = {
      tree: TREE,
      cause: new Error("failed"),
      signal: new AbortController().signal,
      lease: {} as never,
    };
    const skipRec = closedOf(entryOf("skip")).undo;
    if (skipRec === undefined) throw new Error("expected skip record");
    const first = undoneOf({ skipped: [skipRec] });
    const undo = vi.fn().mockResolvedValue(first);

    const out = await undoneInFull(
      sites,
      call,
      { known: [entryOf("a")], mirrored: [], unknown: [] },
      undo,
    );

    expect(out).toBe(first);
    expect(mocks.assertNoneLost).not.toHaveBeenCalled();
  });

  it("for a cancel end runs late owed undos and merges closed, failures, and skipped", async () => {
    const sites = sitesOf({ b: 1 });
    const call = {
      tree: TREE,
      cause: new ExecutionCancelledError({ message: "stop" }),
      signal: new AbortController().signal,
      lease: {} as never,
    };
    const owedEntry = entryOf("owed-1");
    const lateEntry = entryOf("late-1");
    const byHand = [{ name: "m", callId: "c1", needsUndoByHand: true as const }];
    const lateByHand = [{ name: "m2", callId: "c2", needsUndoByHand: true as const }];
    mocks.openedUndos
      .mockResolvedValueOnce({ entries: [owedEntry], byHand, usage: [USAGE] })
      .mockResolvedValueOnce({ entries: [lateEntry], byHand: lateByHand, usage: [] });
    const c1 = closedOf(owedEntry);
    const c2 = closedOf(lateEntry);
    const f1 = c1.undo;
    const f2 = c2.undo;
    const s2 = closedOf(entryOf("s2")).undo;
    if (f1 === undefined || f2 === undefined || s2 === undefined) {
      throw new Error("expected undo records");
    }
    const first = undoneOf({ closed: [c1], failures: [f1] });
    const second = undoneOf({
      closed: [c2],
      failures: [f2],
      skipped: [s2],
    });
    const undo = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    const out = await undoneInFull(
      sites,
      call,
      { known: [entryOf("k")], mirrored: [entryOf("mir")], unknown: [] },
      undo,
    );

    expect(mocks.assertNoneOwed).toHaveBeenCalledWith(sites, call, byHand);
    expect(mocks.openedUndos).toHaveBeenNthCalledWith(
      2,
      sites,
      [entryOf("k"), entryOf("mir"), c1],
      [],
    );
    expect(mocks.assertNoneUnknown).toHaveBeenCalledWith(lateByHand);
    expect(undo).toHaveBeenNthCalledWith(1, [entryOf("k"), owedEntry]);
    expect(undo).toHaveBeenNthCalledWith(2, [entryOf("k"), entryOf("mir"), c1, lateEntry]);
    expect(out.closed).toEqual([c1, c2]);
    expect(out.failures).toEqual([f1, f2]);
    expect(out.skipped).toEqual([s2]);
  });

  it("omits skipped when neither run skipped anything", async () => {
    const sites = sitesOf();
    const call = {
      tree: TREE,
      cause: new ExecutionCancelledError({ message: "stop" }),
      signal: new AbortController().signal,
      lease: {} as never,
    };
    const lateEntry = entryOf("late-1");
    mocks.openedUndos
      .mockResolvedValueOnce({ entries: [], byHand: [], usage: [] })
      .mockResolvedValueOnce({ entries: [lateEntry], byHand: [], usage: [] });
    const undo = vi.fn().mockResolvedValueOnce(undoneOf()).mockResolvedValueOnce(undoneOf());

    const out = await undoneInFull(sites, call, { known: [], mirrored: [], unknown: [] }, undo);

    expect("skipped" in out).toBe(false);
  });
});
