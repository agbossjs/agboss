/**
 * #1850 / #1843 (unwind-root shard): unit tests for `root-losses.ts`, `root-loss-take.ts`, and `step-loss.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../../src/app/app-deps.js";
import {
  assertNoneLost,
  assertNoneOwed,
  rootLossKept,
} from "../../../src/app/compensation/root-losses.js";
import { unsettledLossOf } from "../../../src/app/compensation/step-loss.js";
import type { TreeUndoSites } from "../../../src/app/compensation/tree-undo-sites.js";
import { childLossesOnly, lossOfAnyRoot, rootLossOf } from "../../../src/app/root-loss-take.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { placeOfEntry } from "../../../src/flow/runtime/compensation/step-place.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import {
  keepUnknownEffects,
  markEffectsTold,
  unknownEffectsOf,
} from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { idempotencyKeyOf } from "../../../src/flow/context/idempotency.js";
import { EffectOutcomeUnknownError } from "../../../src/flow/runtime/hold-errors.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { entryOf, TREE } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  runEffectsOf: vi.fn(),
  withCallsTold: vi.fn(),
  runLossKept: vi.fn(),
  runLostEffectsOf: vi.fn(),
  recordedCallsListed: vi.fn(),
  settledChildrenOf: vi.fn(),
  assertNoneUnknown: vi.fn(),
  lossAt: vi.fn(),
  settleLoss: vi.fn(),
  effectUndoTargetOf: vi.fn(),
  isUndoneForOther: vi.fn(),
  readFencedUndoState: vi.fn(),
  canUnwind: vi.fn(),
}));

vi.mock("../../../src/app/remote/effects-under-way.js", () => ({
  runEffectsOf: mocks.runEffectsOf,
}));
vi.mock("../../../src/app/compensation/calls-told.js", () => ({
  withCallsTold: mocks.withCallsTold,
}));
vi.mock("../../../src/app/remote/child-losses.js", () => ({
  runLossKept: mocks.runLossKept,
  runLostEffectsOf: mocks.runLostEffectsOf,
  lossAt: mocks.lossAt,
  settleLoss: mocks.settleLoss,
}));
vi.mock("../../../src/app/compensation/recorded-calls.js", () => ({
  recordedCallsListed: mocks.recordedCallsListed,
}));
vi.mock("../../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: mocks.settledChildrenOf,
  assertNoneUnknown: mocks.assertNoneUnknown,
}));
vi.mock("../../../src/infrastructure/effect-undo-read.js", () => ({
  effectUndoTargetOf: mocks.effectUndoTargetOf,
  isUndoneForOther: mocks.isUndoneForOther,
  readFencedUndoState: mocks.readFencedUndoState,
}));
vi.mock("../../../src/app/compensation/root-unwind.js", () => ({
  canUnwind: mocks.canUnwind,
}));

function depsOf(
  options: {
    trees?: InMemoryExecutionTreeRepository | undefined;
    compensation?: boolean;
    pause?: boolean;
    queue?: boolean;
    remoteChildren?: object | undefined;
    outboundCalls?: readonly unknown[];
    visits?: readonly unknown[];
  } = {},
) {
  const trees =
    "trees" in options
      ? options.trees
      : new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const registry = new CompensationRegistry();
  const warn = vi.fn();
  const compensation: Partial<NonNullable<AppDeps["compensation"]>> = {
    trees,
    registry,
    outboundCalls:
      options.outboundCalls === undefined
        ? undefined
        : ({
            findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue(options.outboundCalls),
          } as never),
  };
  const remoteChildren: Partial<NonNullable<AppDeps["remoteChildren"]>> = {
    settled: vi.fn(),
    queue:
      options.queue === false
        ? undefined
        : ({
            findAllByTenantIdAndRootExecutionId: vi
              .fn()
              .mockResolvedValue([{ executionId: "child-q" }]),
          } as never),
  };
  const deps: Partial<AppDeps> = {
    config: { name: "desk" } as AppDeps["config"],
    log: { warn } as never,
    pause: options.pause === false ? undefined : ({ checkpointer: {} } as AppDeps["pause"]),
    compensation:
      options.compensation === false ? undefined : (compensation as AppDeps["compensation"]),
    remoteChildren:
      "remoteChildren" in options
        ? (options.remoteChildren as AppDeps["remoteChildren"])
        : (remoteChildren as AppDeps["remoteChildren"]),
    stepEntries:
      options.visits === undefined
        ? undefined
        : ({ visits: { openOf: () => options.visits } } as never),
  };
  return { deps: deps as AppDeps, trees, registry, warn };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canUnwind.mockReturnValue(true);
  mocks.runEffectsOf.mockResolvedValue({
    underWay: [{ effect: { name: "pay" } }],
    succeeded: new Set(["s1"]),
  });
  mocks.withCallsTold.mockImplementation((_c: unknown, _t: unknown, u: unknown) =>
    Promise.resolve(u),
  );
  mocks.runLossKept.mockResolvedValue(undefined);
  mocks.runLostEffectsOf.mockResolvedValue([]);
  mocks.recordedCallsListed.mockResolvedValue([]);
  mocks.settledChildrenOf.mockResolvedValue([]);
  mocks.assertNoneUnknown.mockImplementation((list: readonly unknown[]) => {
    if (list.length > 0) throw new EffectOutcomeUnknownError(list as never);
  });
  mocks.lossAt.mockResolvedValue({ run: 1, isToldByCalls: false });
  mocks.settleLoss.mockResolvedValue(undefined);
  mocks.effectUndoTargetOf.mockReturnValue(undefined);
  mocks.isUndoneForOther.mockReturnValue(false);
  mocks.readFencedUndoState.mockResolvedValue(undefined);
});

describe("rootLossKept and assertNoneLost", () => {
  it("returns early without compensation trees", async () => {
    const { deps } = depsOf({ compensation: false });
    await rootLossKept(deps, TREE, false);
    expect(mocks.runLossKept).not.toHaveBeenCalled();

    await assertNoneLost(
      deps,
      { tree: TREE, signal: new AbortController().signal, lease: {} as never },
      [],
    );
    expect(mocks.runLostEffectsOf).not.toHaveBeenCalled();
    expect(mocks.assertNoneUnknown).toHaveBeenCalledWith([]);
  });

  it("reads rootEffectsOf, forwards child queue ids and callsTold, and handles unreadable/no-pause/errors", async () => {
    const { deps } = depsOf({ outboundCalls: [] });
    await rootLossKept(deps, TREE, false);
    expect(mocks.runEffectsOf).toHaveBeenCalledWith(
      expect.objectContaining({ deps, tenantId: "acme", rootExecutionId: "root-1" }),
      new Set(["child-q"]),
    );
    expect(mocks.runLossKept).toHaveBeenCalledWith(
      deps.compensation?.trees,
      { tenantId: "acme", rootExecutionId: "root-1", executionId: "root-1", workflow: "desk" },
      expect.objectContaining({ underWay: [{ effect: { name: "pay" } }] }),
    );

    // unreadable skips reading checkpoint and passes undefined found
    mocks.runEffectsOf.mockClear();
    await rootLossKept(deps, TREE, true);
    expect(mocks.runEffectsOf).not.toHaveBeenCalled();
    expect(mocks.withCallsTold).toHaveBeenLastCalledWith(
      { outboundCalls: deps.compensation?.outboundCalls },
      TREE,
      [],
    );
    expect(mocks.runLossKept).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    );

    // missing queue defaults to empty set
    const noQueue = depsOf({ queue: false }).deps;
    await rootLossKept(noQueue, TREE, false);
    expect(mocks.runEffectsOf).toHaveBeenLastCalledWith(expect.anything(), new Set());

    // missing remoteChildren defaults to empty set without throwing
    mocks.runEffectsOf.mockClear();
    const noRemote = depsOf({ remoteChildren: undefined }).deps;
    await rootLossKept(noRemote, TREE, false);
    expect(mocks.runEffectsOf).toHaveBeenCalledWith(expect.anything(), new Set());

    // pause disabled or runEffectsOf throwing yields undefined found
    const noPause = depsOf({ pause: false }).deps;
    await rootLossKept(noPause, TREE, false);
    expect(mocks.runLossKept).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    );

    mocks.runEffectsOf.mockRejectedValueOnce(new Error("corrupt"));
    await rootLossKept(deps, TREE, false);
    expect(mocks.runLossKept).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      undefined,
    );
  });

  it("keeps newly found root losses and re-checks settledChildrenOf; merges registry entries in succeeded callback", async () => {
    const { deps, registry } = depsOf();
    const regEntry = entryOf("reg-1");
    registry.write(TREE, [regEntry]);
    mocks.runLostEffectsOf.mockImplementation(
      async (_t: unknown, _r: unknown, fn: () => Promise<{ succeeded: ReadonlySet<string> }>) => {
        const res = await fn();
        expect(res.succeeded).toEqual(new Set(["s1", placeOfEntry(regEntry)]));
        return [{ name: "lost-step" }];
      },
    );
    mocks.settledChildrenOf.mockResolvedValue([{ name: "lost-step" }]);

    await expect(
      assertNoneLost(
        deps,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    expect(mocks.settledChildrenOf).toHaveBeenCalledOnce();

    // missing registry omits local entries cleanly
    const noReg = depsOf();
    (noReg.deps.compensation as { registry?: unknown }).registry = undefined;
    mocks.runLostEffectsOf.mockImplementationOnce(
      async (_t: unknown, _r: unknown, fn: () => Promise<{ succeeded: ReadonlySet<string> }>) => {
        const res = await fn();
        expect(res.succeeded).toEqual(new Set(["s1"]));
        return [];
      },
    );
    await assertNoneLost(
      noReg.deps,
      { tree: TREE, signal: new AbortController().signal, lease: {} as never },
      [],
    );

    // unreadable checkpoint (no pause) omits stored succeeded cleanly
    const noPause = depsOf({ pause: false });
    noPause.registry.write(TREE, [regEntry]);
    mocks.runLostEffectsOf.mockImplementationOnce(
      async (_t: unknown, _r: unknown, fn: () => Promise<{ succeeded: ReadonlySet<string> }>) => {
        const res = await fn();
        expect(res.succeeded).toEqual(new Set([placeOfEntry(regEntry)]));
        return [];
      },
    );
    await assertNoneLost(
      noPause.deps,
      { tree: TREE, signal: new AbortController().signal, lease: {} as never },
      [],
    );
  });
});

describe("assertNoneOwed", () => {
  it("returns early without trees", async () => {
    const { deps } = depsOf({ compensation: false });
    await assertNoneOwed(
      { deps } as TreeUndoSites,
      { tree: TREE, signal: new AbortController().signal, lease: {} as never },
      [],
    );
    expect(mocks.assertNoneUnknown).not.toHaveBeenCalled();
  });

  it("records pending calls of open undoable visits, keeps untold by-hand effects when remoteChildren.settled is absent, and deduplicates", async () => {
    const openVisit = { executionId: "root-1", nodeId: "pay", visitNumber: 1, isUndoable: true };
    const legacyVisit = { executionId: "root-1", nodeId: "legacy", visitNumber: 1 };
    const plainVisit = {
      executionId: "root-1",
      nodeId: "plain",
      visitNumber: 1,
      isUndoable: false,
    };
    const { deps, trees } = depsOf({
      remoteChildren: undefined,
      visits: [openVisit, legacyVisit, plainVisit],
      outboundCalls: [
        {
          status: OutboundCallStatus.Pending,
          name: "charge",
          idempotencyKey: "c-1",
          executionId: "root-1",
          step: { nodeId: "pay", visitNumber: 1 },
        },
        {
          status: OutboundCallStatus.Pending,
          name: "legacy-charge",
          idempotencyKey: "c-legacy",
          executionId: "root-1",
          step: { nodeId: "legacy", visitNumber: 1 },
        },
        {
          status: OutboundCallStatus.Pending,
          name: "plain-charge",
          idempotencyKey: "c-plain",
          executionId: "root-1",
          step: { nodeId: "plain", visitNumber: 1 },
        },
        {
          status: OutboundCallStatus.Pending,
          name: "other-exec",
          idempotencyKey: "c-other",
          executionId: "other-1",
          step: { nodeId: "pay", visitNumber: 1 },
        },
        {
          status: OutboundCallStatus.Pending,
          name: "ghost-call",
          idempotencyKey: "c-ghost",
          executionId: "root-1",
          step: { nodeId: "ghost", visitNumber: 1 },
        },
        {
          status: OutboundCallStatus.Completed,
          name: "done",
          idempotencyKey: "c-2",
          executionId: "root-1",
          step: { nodeId: "pay", visitNumber: 1 },
        },
      ],
    });
    if (trees === undefined) throw new Error("expected trees");
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "manual", callId: "m-1", needsUndoByHand: true },
      { name: "pending-other", callId: "p-1" },
    ]);
    const same = { name: "manual", callId: "m-1", needsUndoByHand: true as const };
    mocks.settledChildrenOf.mockResolvedValue([same]);
    mocks.recordedCallsListed.mockResolvedValue([
      { name: "missing", callId: "m-2", needsUndoByHand: true },
    ]);

    await expect(
      assertNoneOwed(
        { deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [same],
      ),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);

    const passed = mocks.assertNoneUnknown.mock.calls[0]?.[0] as { callId?: string }[];
    expect(passed.map((e) => e.callId)).toEqual(["m-1", "m-2"]);

    const kept = await unknownEffectsOf({ trees, tree: TREE });
    expect(kept.effects.filter((e) => e.callId?.startsWith("c-"))).toEqual([
      {
        name: "charge",
        callId: "c-1",
        executionId: "root-1",
        undoOf: idempotencyKeyOf(openVisit),
      },
      {
        name: "legacy-charge",
        callId: "c-legacy",
        executionId: "root-1",
        undoOf: idempotencyKeyOf(legacyVisit),
      },
    ]);

    // untoldByHand alone (nothing in settled, byHand, or recordedCallsListed) holds only needsUndoByHand
    const untoldOnly = depsOf({ remoteChildren: undefined });
    if (untoldOnly.trees === undefined) throw new Error("expected trees");
    await keepUnknownEffects({ trees: untoldOnly.trees, tree: TREE }, "root-1", [
      { name: "manual", callId: "m-only", needsUndoByHand: true },
      { name: "pending-other", callId: "p-only" },
    ]);
    mocks.assertNoneUnknown.mockClear();
    mocks.settledChildrenOf.mockResolvedValue([]);
    mocks.recordedCallsListed.mockResolvedValue([]);
    await expect(
      assertNoneOwed(
        { deps: untoldOnly.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
    expect(
      (mocks.assertNoneUnknown.mock.calls[0]?.[0] as { callId?: string }[]).map((e) => e.callId),
    ).toEqual(["m-only"]);

    // no open visits and no outboundCalls: skips reading trees for keepUnknownEffects
    const quiet = depsOf({ remoteChildren: { settled: vi.fn() }, visits: [] });
    if (quiet.trees === undefined) throw new Error("expected trees");
    const findSpy = vi.spyOn(quiet.trees, "findByIdInTree");
    mocks.settledChildrenOf.mockResolvedValue([]);
    mocks.recordedCallsListed.mockResolvedValue([]);
    await expect(
      assertNoneOwed(
        { deps: quiet.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();
    expect(findSpy).not.toHaveBeenCalled();

    // open undoable visit with no outboundCalls store does not throw or record
    const noCallsStore = depsOf({
      remoteChildren: { settled: vi.fn() },
      visits: [openVisit],
      outboundCalls: undefined,
    });
    if (noCallsStore.trees === undefined) throw new Error("expected trees");
    const findNoCalls = vi.spyOn(noCallsStore.trees, "findByIdInTree");
    await expect(
      assertNoneOwed(
        { deps: noCallsStore.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();
    expect(findNoCalls).not.toHaveBeenCalled();

    // only non-undoable open visit skips querying outboundCalls
    const plainOnly = depsOf({
      remoteChildren: { settled: vi.fn() },
      visits: [plainVisit],
      outboundCalls: [],
    });
    await expect(
      assertNoneOwed(
        { deps: plainOnly.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();
    expect(
      plainOnly.deps.compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId,
    ).not.toHaveBeenCalled();

    // when remoteChildren.settled is defined, untoldByHand returns []
    const withRemote = depsOf({ remoteChildren: { settled: vi.fn() } });
    if (withRemote.trees === undefined) throw new Error("expected trees");
    await keepUnknownEffects({ trees: withRemote.trees, tree: TREE }, "root-1", [
      { name: "untold-remote", callId: "ur-1", needsUndoByHand: true },
    ]);
    mocks.settledChildrenOf.mockResolvedValue([]);
    mocks.recordedCallsListed.mockResolvedValue([]);
    await expect(
      assertNoneOwed(
        { deps: withRemote.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();

    // once marked told, untoldByHand returns []
    await markEffectsTold({ trees, tree: TREE });
    mocks.settledChildrenOf.mockResolvedValue([]);
    mocks.recordedCallsListed.mockResolvedValue([]);
    await expect(
      assertNoneOwed(
        { deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();
  });

  it("skips querying effects-told/0 when count is 0 and remoteChildren.settled is absent", async () => {
    const emptyNoRemote = depsOf({ remoteChildren: undefined, visits: [] });
    if (emptyNoRemote.trees === undefined) throw new Error("expected trees");
    const emptyFindSpy = vi.spyOn(emptyNoRemote.trees, "findByIdInTree");
    mocks.settledChildrenOf.mockResolvedValue([]);
    mocks.recordedCallsListed.mockResolvedValue([]);
    await expect(
      assertNoneOwed(
        { deps: emptyNoRemote.deps } as TreeUndoSites,
        { tree: TREE, signal: new AbortController().signal, lease: {} as never },
        [],
      ),
    ).resolves.toBeUndefined();
    expect(emptyFindSpy).not.toHaveBeenCalledWith(TREE, "@agboss/effects-told/0");
  });
});

describe("root-loss-take", () => {
  it("rootLossOf skips when !canUnwind, logs and rethrows on failure", async () => {
    const { deps, warn } = depsOf();
    mocks.canUnwind.mockReturnValue(false);
    await rootLossOf(deps)(TREE, false);
    expect(mocks.runLossKept).not.toHaveBeenCalled();

    mocks.canUnwind.mockReturnValue(true);
    mocks.runLossKept.mockRejectedValueOnce(new TypeError("write failed"));
    await expect(rootLossOf(deps)(TREE, false)).rejects.toThrow("write failed");
    expect(warn).toHaveBeenCalledWith(
      "execution.undo-not-kept",
      expect.stringContaining("root-1"),
      { executionId: "root-1", tenantId: "acme" },
    );
    expect(warn.mock.calls[0]?.[1]).toContain("TypeError");
  });

  it("childLossesOnly rejects with TypeError naming rootExecutionId", async () => {
    await expect(childLossesOnly(TREE)).rejects.toThrow(/root-1/);
    await expect(childLossesOnly(TREE)).rejects.toBeInstanceOf(TypeError);
  });

  it("lossOfAnyRoot rejects for missing record or unknown workflow, and delegates otherwise", async () => {
    const { deps } = depsOf();
    const records = {
      findByTenantIdAndRunId: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ workflow: "ghost" })
        .mockResolvedValueOnce({ workflow: "desk" }),
    };
    const fn = lossOfAnyRoot(records, (wf) => (wf === "desk" ? deps : undefined));

    await expect(fn(TREE, false)).rejects.toThrow(/root-1/);
    await expect(fn(TREE, false)).rejects.toThrow(/root-1/);
    await expect(fn(TREE, false)).resolves.toBeUndefined();
    expect(mocks.runLossKept).toHaveBeenCalledOnce();
  });
});

describe("step-loss unsettledLossOf", () => {
  const step = {
    tree: TREE,
    holderId: "root-1",
    place: "pay:1",
    effect: { name: "pay", executionId: "root-1" },
    at: { nodeId: "pay", visitNumber: 1 },
    error: new Error("undone"),
  };

  it("settles without hold when EffectUndone was undone by another execution (outbound and fenced)", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    mocks.effectUndoTargetOf.mockReturnValue({ kind: "outbound", key: "k-out" });
    mocks.isUndoneForOther.mockReturnValue(true);
    const findByKey = vi.fn().mockResolvedValue({ undoState: "undone", reliedBy: [] });
    const out = await unsettledLossOf(
      { trees, outboundCalls: { findAllByTenantIdAndRootExecutionId: vi.fn(), findByKey } },
      step,
    );
    expect(out).toBeUndefined();
    expect(findByKey).toHaveBeenCalledWith("k-out");
    expect(mocks.settleLoss).toHaveBeenCalledOnce();

    // fenced path
    mocks.effectUndoTargetOf.mockReturnValue({ kind: "fenced", key: "k-fence" });
    mocks.readFencedUndoState.mockResolvedValue({ undoState: "undone" });
    expect(await unsettledLossOf({ trees, fencedEffects: {} }, step)).toBeUndefined();
    expect(mocks.readFencedUndoState).toHaveBeenCalledWith({}, "k-fence");
  });

  it("holds on read errors (except handover which rethrows) and missing records", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    mocks.effectUndoTargetOf.mockReturnValue({ kind: "outbound", key: "k-out" });
    const findByKey = vi.fn().mockResolvedValue(undefined);
    expect(
      await unsettledLossOf(
        { trees, outboundCalls: { findAllByTenantIdAndRootExecutionId: vi.fn(), findByKey } },
        step,
      ),
    ).toBeInstanceOf(EffectOutcomeUnknownError);

    const trees2 = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    mocks.readFencedUndoState.mockRejectedValueOnce(new Error("boom"));
    mocks.effectUndoTargetOf.mockReturnValue({ kind: "fenced", key: "k-f" });
    expect(await unsettledLossOf({ trees: trees2, fencedEffects: {} }, step)).toBeInstanceOf(
      EffectOutcomeUnknownError,
    );

    const handover = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    mocks.readFencedUndoState.mockRejectedValueOnce(handover);
    await expect(unsettledLossOf({ trees: trees2, fencedEffects: {} }, step)).rejects.toBe(
      handover,
    );
  });

  it("handles undefined outboundCalls when isToldByCalls is true", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    mocks.lossAt.mockResolvedValue({ run: 1, isToldByCalls: true });
    expect(await unsettledLossOf({ trees }, step)).toBeInstanceOf(EffectOutcomeUnknownError);
  });
});
