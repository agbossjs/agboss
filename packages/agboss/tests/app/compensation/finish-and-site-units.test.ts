/**
 * #1850 / #1852 (unwind-root shard): unit tests for `finish-check.ts`, `finish-reversed.ts`,
 * `root-unwind-site.ts`, and extra cases of `root-unwind.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../../src/app/app-deps.js";
import { assertNothingLeft } from "../../../src/app/compensation/finish-check.js";
import { withoutFinish } from "../../../src/app/compensation/finish-reversed.js";
import {
  buildUnwindSite,
  heldStopReasonOf,
  recordsOf,
  settleTreeBodies,
  type RootUnwindContext,
} from "../../../src/app/compensation/root-unwind-site.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
} from "../../../src/flow/compensation.js";
import { NO_UNDO } from "../../../src/flow/runtime/compensation/entry-status.js";
import { undoOf, UndoKind } from "../../../src/flow/runtime/compensation/undo-names.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { UndoScope } from "../../../src/infrastructure/execution-undo.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { closedOf, entryOf, TREE } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  canLeaveEntries: vi.fn(),
  settledChildrenOf: vi.fn(),
  assertNoneLost: vi.fn(),
  checkpointOf: vi.fn(),
  canUnwind: vi.fn(),
  treeStateOf: vi.fn(),
  unwound: vi.fn(),
  bodiesSettled: vi.fn(),
  heldStopStatusOf: vi.fn(),
  treeErrorOf: vi.fn(),
  undoLedgerOf: vi.fn(),
  withUndoneMarks: vi.fn(),
  markUndone: vi.fn(),
  undoSiteOf: vi.fn(),
  cutOffRecordOf: vi.fn(),
}));

vi.mock("../../../src/flow/runtime/compensation/held-entries.js", () => ({
  canLeaveEntries: mocks.canLeaveEntries,
}));
vi.mock("../../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: mocks.settledChildrenOf,
}));
vi.mock("../../../src/app/compensation/root-losses.js", () => ({
  assertNoneLost: mocks.assertNoneLost,
}));
vi.mock("../../../src/app/compensation/root-unwind.js", () => ({
  canUnwind: mocks.canUnwind,
  checkpointOf: mocks.checkpointOf,
  marksOf: () => ({ trees: {}, tree: TREE }),
}));
vi.mock("../../../src/app/pause-frame.js", () => ({
  treeStateOf: mocks.treeStateOf,
}));
vi.mock("../../../src/flow/runtime/compensation/unwind.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/flow/runtime/compensation/unwind.js")>()),
  unwound: mocks.unwound,
  bodiesSettled: mocks.bodiesSettled,
}));
vi.mock("../../../src/app/held-stop-check.js", () => ({
  heldStopStatusOf: mocks.heldStopStatusOf,
}));
vi.mock("../../../src/app/compensation/tree-failures.js", () => ({
  treeErrorOf: mocks.treeErrorOf,
}));
vi.mock("../../../src/app/compensation/undone-in-full.js", () => ({
  undoLedgerOf: mocks.undoLedgerOf,
}));
vi.mock("../../../src/flow/runtime/compensation/unwinding-marks.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/unwinding-marks.js")
  >()),
  withUndoneMarks: mocks.withUndoneMarks,
  markUndone: mocks.markUndone,
}));
vi.mock("../../../src/app/compensation/tree-undo-sites.js", () => ({
  undoSiteOf: mocks.undoSiteOf,
}));
vi.mock("../../../src/app/compensation/tree-unwind-state.js", () => ({
  cutOffRecordOf: mocks.cutOffRecordOf,
  markTreeUndo: vi.fn(),
  treeHasUndoableActions: vi.fn(),
}));

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function depsOf(
  options: { hasChild?: boolean; clock?: VirtualClock | undefined; timeout?: number } = {},
) {
  const registry = new CompensationRegistry();
  const nodeOf = (
    id: string,
    kind: ComponentKind.Action | ComponentKind.Workflow,
  ): Partial<AppDeps["graph"]["nodes"] extends ReadonlyMap<string, infer V> ? V : never> => ({
    id: id as never,
    kind,
  });
  const nodes = new Map(
    options.hasChild === false
      ? [["a", nodeOf("a", ComponentKind.Action)]]
      : [["child", nodeOf("child", ComponentKind.Workflow)]],
  );
  const graph: Partial<AppDeps["graph"]> = { nodes: nodes as AppDeps["graph"]["nodes"] };
  const compensation: Partial<NonNullable<AppDeps["compensation"]>> = {
    registry,
    trees: {} as never,
    timeout: options.timeout as NonNullable<AppDeps["compensation"]>["timeout"],
  };
  const deps: Partial<AppDeps> = {
    config: { name: "desk" } as AppDeps["config"],
    graph: graph as AppDeps["graph"],
    clock: "clock" in options ? options.clock : new VirtualClock(),
    compensation: compensation as AppDeps["compensation"],
    turns: {
      threadOwner: vi.fn().mockResolvedValue({ owner: "alice" }),
      findByTenantIdAndRunId: vi.fn().mockResolvedValue(undefined),
    } as never,
    remoteChildren: {} as AppDeps["remoteChildren"],
    stepEntries: undefined,
  };
  return { deps: deps as AppDeps, registry };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canLeaveEntries.mockReturnValue(true);
  mocks.canUnwind.mockReturnValue(true);
  mocks.settledChildrenOf.mockResolvedValue([]);
  mocks.assertNoneLost.mockResolvedValue(undefined);
  mocks.checkpointOf.mockResolvedValue({ entries: [], namespaces: new Map(), children: new Map() });
  mocks.treeStateOf.mockResolvedValue({});
  mocks.withUndoneMarks.mockImplementation((_m: unknown, e: readonly unknown[]) =>
    Promise.resolve(e),
  );
  mocks.undoLedgerOf.mockReturnValue({
    record: vi.fn().mockResolvedValue(undefined),
    tally: (u: readonly unknown[]) => u,
  });
  mocks.unwound.mockResolvedValue({
    failures: [],
    usage: [],
    finish: vi.fn().mockResolvedValue(undefined),
  });
  mocks.bodiesSettled.mockResolvedValue(undefined);
  mocks.heldStopStatusOf.mockResolvedValue("ok");
  mocks.treeErrorOf.mockImplementation((cause: unknown) => cause);
  mocks.undoSiteOf.mockReturnValue({ site: true });
  mocks.cutOffRecordOf.mockReturnValue({ cutOff: true });
});

describe("withoutFinish (finish-reversed.ts)", () => {
  it("reopens finish-committed entries in memory and checkpoint unless answer is recorded", async () => {
    const { deps, registry } = depsOf();
    const kept = { ...entryOf("kept"), status: CompensationEntryStatus.Committed };
    const withCommitter = {
      ...entryOf("committer"),
      status: CompensationEntryStatus.Committed,
      committer: "other",
    };
    const failedStep = {
      ...entryOf("failed"),
      status: CompensationEntryStatus.Committed,
      isFailedStep: true as const,
    };
    const noUndo = {
      ...entryOf("no-undo"),
      status: CompensationEntryStatus.Committed,
      compensator: NO_UNDO,
    };
    const open = entryOf("open");
    registry.write(TREE, [kept, withCommitter]);

    const reopenSpy = vi.spyOn(registry, "reopen");
    const result = await withoutFinish(deps, TREE, [kept, withCommitter, failedStep, noUndo, open]);

    expect(result.map((e) => [e.key, e.status])).toEqual([
      ["kept", CompensationEntryStatus.Open],
      ["committer", CompensationEntryStatus.Committed],
      ["failed", CompensationEntryStatus.Committed],
      ["no-undo", CompensationEntryStatus.Committed],
      ["open", CompensationEntryStatus.Open],
    ]);
    expect(reopenSpy).toHaveBeenCalledWith(TREE, [
      { ...kept, status: CompensationEntryStatus.Open },
    ]);

    // answered tree keeps them committed
    reopenSpy.mockClear();
    (deps.turns.findByTenantIdAndRunId as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: "answered",
    });
    const unchanged = await withoutFinish(deps, TREE, [kept]);
    expect(unchanged).toEqual([kept]);
    expect(reopenSpy).not.toHaveBeenCalled();
  });

  it("returns entries untouched when nothing is finish-committed or compensation is absent", async () => {
    const { deps, registry } = depsOf();
    const open = entryOf("open");
    const kept = { ...entryOf("kept"), status: CompensationEntryStatus.Committed };
    expect(
      await withoutFinish({ compensation: undefined, turns: deps.turns }, TREE, [open]),
    ).toEqual([open]);
    expect(deps.turns.findByTenantIdAndRunId).not.toHaveBeenCalled();

    // checkpoint-only kept entry (empty registry) must still reopen
    const reopenedOnly = await withoutFinish({ compensation: undefined, turns: deps.turns }, TREE, [
      kept,
    ]);
    expect(reopenedOnly).toEqual([{ ...kept, status: CompensationEntryStatus.Open }]);
    expect(deps.turns.findByTenantIdAndRunId).toHaveBeenCalledTimes(1);

    // registry-only kept entry (checkpoint has only open) must still reopen in registry
    registry.write(TREE, [kept]);
    const reopenSpy = vi.spyOn(registry, "reopen");
    expect(await withoutFinish(deps, TREE, [open])).toEqual([open]);
    expect(reopenSpy).toHaveBeenCalledWith(TREE, [
      { ...kept, status: CompensationEntryStatus.Open },
    ]);
  });
});

describe("assertNothingLeft (finish-check.ts)", () => {
  it("checks assertNoneLost when no child can leave entries and canUnwind is true", async () => {
    const { deps } = depsOf({ hasChild: false });
    await assertNothingLeft(deps, STATE, {
      kept: [],
      signal: new AbortController().signal,
      lease: {} as never,
    });
    expect(mocks.settledChildrenOf).not.toHaveBeenCalled();
    expect(mocks.assertNoneLost).toHaveBeenCalledWith(
      deps,
      expect.objectContaining({ tree: TREE }),
      [],
    );

    mocks.assertNoneLost.mockClear();
    mocks.canUnwind.mockReturnValue(false);
    await assertNothingLeft(deps, STATE, {
      kept: [],
      signal: new AbortController().signal,
      lease: {} as never,
    });
    expect(mocks.assertNoneLost).not.toHaveBeenCalled();
  });

  it("checks canLeaveEntries with mixed action and workflow nodes and reads mirrored registry entries", async () => {
    const { deps, registry } = depsOf();
    const nodes = new Map([
      ["act", { id: "act", kind: ComponentKind.Action }],
      ["child", { id: "child", kind: ComponentKind.Workflow }],
    ]);
    (deps.graph as { nodes: unknown }).nodes = nodes;
    const regOpen = { ...entryOf("reg-open"), executionId: "child-1" };
    registry.write(TREE, [regOpen]);
    await assertNothingLeft(deps, STATE, {
      kept: [],
      signal: new AbortController().signal,
      lease: {} as never,
    });
    expect(mocks.settledChildrenOf).toHaveBeenCalledOnce();
    expect((mocks.unwound.mock.calls[0]?.[0] as { known: (typeof regOpen)[] }).known).toEqual([
      regOpen,
    ]);

    mocks.withUndoneMarks.mockClear();
    await assertNothingLeft({ ...deps, compensation: undefined }, STATE, {
      kept: [],
      signal: new AbortController().signal,
      lease: {} as never,
    });
    expect(mocks.withUndoneMarks).toHaveBeenCalledWith(expect.anything(), []);
  });

  it("throws interrupted or fenced error when entries are left open", async () => {
    const { deps } = depsOf();
    const open = entryOf("child-1");
    mocks.checkpointOf.mockResolvedValue({
      entries: [open],
      namespaces: new Map(),
      children: new Map(),
    });
    const stop = new Error("stopped");

    await expect(
      assertNothingLeft(deps, STATE, {
        kept: [],
        signal: new AbortController().signal,
        lease: {} as never,
        interrupted: () => Promise.resolve(stop),
      }),
    ).rejects.toBe(stop);

    await expect(
      assertNothingLeft(deps, STATE, {
        kept: [],
        signal: new AbortController().signal,
        lease: {} as never,
        isFenced: () => Promise.resolve(true),
      }),
    ).rejects.toThrow(/t-1/);
  });

  it("undoes left entries excluding root kept entries, calls callbacks, and throws treeErrorOf when different", async () => {
    const { deps } = depsOf();
    const rootKept = entryOf("root-k");
    const childB = { ...entryOf("child-b"), executionId: "child-1" };
    const childA = { ...entryOf("child-a"), executionId: "child-1" };
    const lease = { tag: "l-1" } as never;
    const signal = new AbortController().signal;
    const finish = vi.fn().mockResolvedValue(undefined);
    const record = vi.fn().mockResolvedValue(undefined);
    mocks.undoLedgerOf.mockReturnValue({ record, tally: (u: readonly unknown[]) => u });
    const namespaces = new Map([["child-1", "child"]]);
    const children = new Map([["child-1", { id: "child-1" }]]);
    mocks.checkpointOf.mockResolvedValue({
      entries: [rootKept, childB, childA],
      namespaces,
      children,
    });
    mocks.unwound.mockResolvedValue({ failures: [{ f: 1 }], usage: [{ u: 1 }], finish });
    const raised = new Error("comp-failed");
    mocks.treeErrorOf.mockReturnValue(raised);

    await expect(
      assertNothingLeft(deps, STATE, {
        kept: [rootKept],
        signal,
        lease,
      }),
    ).rejects.toBe(raised);

    const arg = mocks.unwound.mock.calls[0]?.[0] as {
      covers: (e: typeof childA) => boolean;
      runs: (e: typeof childA) => boolean;
      known: (typeof childA)[];
      others: (typeof childA)[];
      goesOn: string;
      clock: unknown;
      timeout: number;
      isSealing: boolean;
      undoSiteOf: (e: typeof childA) => unknown;
      onUndone: (e: typeof childA) => unknown;
      beginning: {
        undo: { undoId: string; scope: string };
        lease: unknown;
        cause: Error;
        reason: CompensationReason;
      };
    };
    expect(arg.known).toEqual([childB, childA]);
    expect(arg.others).toEqual([childB, childA, rootKept]);
    expect(arg.goesOn).toBe("root-1");
    expect(arg.covers(childA)).toBe(true);
    expect(arg.covers(rootKept)).toBe(false);
    expect(arg.runs(childA)).toBe(true);
    expect(arg.runs(rootKept)).toBe(false);
    expect(arg.clock).toBe(deps.clock);
    expect(arg.timeout).toBe(COMPENSATION_TIMEOUT);
    expect(arg.isSealing).toBe(false);
    expect(arg.beginning.lease).toBe(lease);
    expect(arg.beginning.reason).toBe(CompensationReason.ExecutionCancelled);
    expect(arg.beginning.undo).toEqual(undoOf(UndoKind.Left, "root-1", "child-a", "child-b"));
    expect(arg.beginning.cause.message).toBe(
      "a child of execution root-1 ended without a finish and left what it had done",
    );
    expect(mocks.treeErrorOf.mock.calls[0]?.[0]).toMatchObject({
      message: "a child of execution root-1 ended without a finish and left what it had done",
    });
    expect(arg.undoSiteOf(childA)).toEqual({ site: true });
    expect(mocks.undoSiteOf).toHaveBeenCalledWith(
      expect.objectContaining({
        deps,
        state: STATE,
        ownerId: "alice",
        signal,
        lease,
        namespaces,
        children,
        reason: CompensationReason.ExecutionCancelled,
      }),
      childA,
    );
    arg.onUndone(childA);
    expect(mocks.markUndone).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith([{ u: 1 }]);
    expect(finish).toHaveBeenCalledOnce();
  });
});

describe("root-unwind-site.ts", () => {
  it("formats recordsOf with root entries before end, closed entries, and skipped records", () => {
    const e1 = { ...closedOf(entryOf("k1")), executionId: "root-1" };
    const e2 = { ...closedOf(entryOf("k2"), CompensationStatus.Failed), executionId: "root-1" };
    const eOther = { ...closedOf(entryOf("k3")), executionId: "child-1" };
    const closed2 = closedOf(entryOf("k2"), CompensationStatus.Compensated);
    const skippedRec = closedOf(entryOf("skip"), CompensationStatus.Failed).undo;
    if (skippedRec === undefined) throw new Error("expected undo record");

    const records = recordsOf(STATE, [e1, e2, eOther], [closed2], [skippedRec]);
    expect(records.map((r) => [r.compensated.idempotencyKey, r.status])).toEqual([
      ["k1", CompensationStatus.Compensated],
      ["k2", CompensationStatus.Compensated],
      ["skip", CompensationStatus.Failed],
    ]);

    const noSkipped = recordsOf(STATE, [e1, e2, eOther], [closed2]);
    expect(noSkipped.map((r) => r.compensated.idempotencyKey)).toEqual(["k1", "k2"]);
  });

  it("maps heldStopStatusOf to exact messages", async () => {
    const { deps } = depsOf();
    mocks.heldStopStatusOf.mockResolvedValueOnce("stopped");
    expect(await heldStopReasonOf(deps, TREE)).toBe(
      "the execution was stopped while its undo was held",
    );
    mocks.heldStopStatusOf.mockResolvedValueOnce("missing");
    expect(await heldStopReasonOf(deps, TREE)).toBe(
      "held-stop state could not be verified (row or store missing); not undoing",
    );
    mocks.heldStopStatusOf.mockResolvedValueOnce("open");
    expect(await heldStopReasonOf(deps, TREE)).toBeUndefined();
  });

  it("buildUnwindSite wires callbacks, defaults clock/timeout, and settleTreeBodies invokes bodiesSettled", async () => {
    const { deps } = depsOf({ clock: undefined });
    const ctx: RootUnwindContext = {
      tree: TREE,
      beginning: {
        undo: { undoId: "u-1", scope: UndoScope.Tree },
        lease: undefined,
        cause: new Error("c"),
        reason: CompensationReason.ExecutionFailed,
      },
      marks: { trees: {} as never, tree: TREE, key: "unwinding" },
      known: [entryOf("a")],
      sites: {} as never,
      reason: CompensationReason.ExecutionFailed,
      record: vi.fn().mockResolvedValue(undefined),
      tally: (u) => u,
      afterLoop: vi.fn().mockResolvedValue([]),
    };

    const site = buildUnwindSite(deps, ctx);
    expect(site.clock).toBe(systemClock);
    expect(site.timeout).toBe(COMPENSATION_TIMEOUT);
    expect(buildUnwindSite({ ...deps, compensation: undefined }, ctx).timeout).toBe(
      COMPENSATION_TIMEOUT,
    );
    expect(site.isSealing).toBe(false);
    expect(site.isWholeTree).toBe(true);
    expect(await site.isWholeRoot?.()).toBe(true);
    expect(site.covers(entryOf("x"))).toBe(true);
    expect(site.runs({} as never)).toBe(true);
    expect(site.undoSiteOf(entryOf("x"))).toEqual({ site: true });
    expect(site.skippedRecordOf?.(entryOf("x"), "why")).toEqual({ cutOff: true });
    await site.onUndone?.(entryOf("x"));
    expect(mocks.markUndone).toHaveBeenCalledOnce();
    await site.stopReasonBeforeUndo?.();
    expect(mocks.heldStopStatusOf).toHaveBeenCalledOnce();

    await settleTreeBodies({ ...deps, compensation: undefined }, TREE, {});
    const bArg = mocks.bodiesSettled.mock.calls[0]?.[0] as {
      covers: (e: unknown) => boolean;
      runs: (e: unknown) => boolean;
      undoSiteOf: () => never;
      tally: (u: readonly unknown[]) => readonly unknown[];
      record: (u: readonly unknown[]) => Promise<void>;
      isSealing: boolean;
      timeout: number;
      clock: unknown;
      known: unknown[];
      beginning: { undo: { undoId: string; scope: string } };
    };
    expect(bArg.beginning.undo).toEqual({ undoId: "", scope: UndoScope.Tree });
    expect(bArg.known).toEqual([]);
    expect(bArg.covers({})).toBe(true);
    expect(bArg.runs({})).toBe(true);
    expect(() => bArg.undoSiteOf()).toThrow(/unreachable/);
    expect(bArg.tally([1])).toEqual([1]);
    await expect(bArg.record([1])).resolves.toBeUndefined();
    expect(bArg.isSealing).toBe(false);
    expect(bArg.timeout).toBe(COMPENSATION_TIMEOUT);
    expect(bArg.clock).toBe(systemClock);
  });
});
