/**
 * #1850 / #1621 (undo-entries shard): unit tests for `lost-step.ts`, `entries-below.ts`,
 * `step-place.ts`, `visit-facts.ts`, and extra `visit-entries.ts` cases.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { entriesBelow } from "../../../src/flow/runtime/compensation/entries-below.js";
import { lossBehind, passThroughHold } from "../../../src/flow/runtime/compensation/lost-step.js";
import {
  placeOf,
  placeOfEntry,
  stepTextOf,
} from "../../../src/flow/runtime/compensation/step-place.js";
import { branchOf } from "../../../src/flow/runtime/compensation/visit-facts.js";
import { entriesOfVisit } from "../../../src/flow/runtime/compensation/visit-entries.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  type CompensationEntry,
  type VisitCompensationSite,
} from "../../../src/flow/compensation.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import type { CheckpointEntries } from "../../../src/flow/runtime/compensation/checkpoint-entries.js";
import type { CompensationParts } from "../../../src/flow/runtime/compensation/registry.js";
import { effectMadeBy, noteEffect } from "../../../src/flow/context/effect-makers.js";
import { entryOf, TREE } from "./fixtures/compensation-entries.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { fencedRefusalOf } from "../../../src/app/lease-lost.js";
import { GraphInterrupt } from "../../../src/langchain-adapter/graph.js";

const mocks = vi.hoisted(() => ({
  unsettledLossOf: vi.fn(),
  isUndoableNode: vi.fn(),
  holdErrorOf: vi.fn(),
  undoOf: vi.fn(),
  lookedAtBy: vi.fn(),
  stepEffectsOf: vi.fn(),
}));

vi.mock("../../../src/app/compensation/step-loss.js", () => ({
  unsettledLossOf: mocks.unsettledLossOf,
}));
vi.mock("../../../src/flow/runtime/compensation/held-entries.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/held-entries.js")
  >()),
  isUndoableNode: mocks.isUndoableNode,
}));
vi.mock("../../../src/app/hold-reason.js", () => ({
  holdErrorOf: mocks.holdErrorOf,
}));
vi.mock("../../../src/flow/analyse/compensation.js", () => ({
  undoOf: mocks.undoOf,
  actionDeclarationOf: () => undefined,
}));
vi.mock("../../../src/flow/runtime/compensation/skipped-undo.js", () => ({
  lookedAtBy: mocks.lookedAtBy,
}));
vi.mock("../../../src/flow/runtime/compensation/step-effects.js", () => ({
  stepEffectsOf: mocks.stepEffectsOf,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isUndoableNode.mockReturnValue(true);
  mocks.holdErrorOf.mockReturnValue(undefined);
  mocks.unsettledLossOf.mockResolvedValue(undefined);
  mocks.undoOf.mockReturnValue(undefined);
  mocks.lookedAtBy.mockReturnValue(undefined);
  mocks.stepEffectsOf.mockReturnValue(undefined);
});

describe("step-place.ts", () => {
  it("formats placeOf, placeOfEntry (with and without launchId/branchIndex), and stepTextOf", () => {
    expect(stepTextOf("pay", 2)).toBe("pay:2");
    expect(placeOf("exec-1", ["pay", 2])).toBe(JSON.stringify(["exec-1", "pay", 2]));

    const plain = { ...entryOf("a"), executionId: "exec-1", action: "pay" };
    expect(placeOfEntry(plain)).toBe(
      JSON.stringify(["exec-1", "pay", plain.compensated.visitNumber]),
    );

    const onlyLaunch = { ...plain, launchId: "L1", branchIndex: undefined };
    expect(placeOfEntry(onlyLaunch)).toBe(
      JSON.stringify(["exec-1", "pay", plain.compensated.visitNumber]),
    );

    const onlyBranch = { ...plain, launchId: undefined, branchIndex: 3 };
    expect(placeOfEntry(onlyBranch)).toBe(
      JSON.stringify(["exec-1", "pay", plain.compensated.visitNumber]),
    );

    const fullBranch = { ...plain, launchId: "L1", branchIndex: 3 };
    expect(placeOfEntry(fullBranch)).toBe(JSON.stringify(["exec-1", "L1", 3]));
  });
});

describe("visit-facts.ts branchOf", () => {
  it("omits branchIndex when undefined and includes it when defined", () => {
    expect(branchOf({} as VisitCompensationSite)).toEqual({});
    expect(branchOf({ branch: { launchId: "L1" } } as VisitCompensationSite)).toStrictEqual({
      launchId: "L1",
    });
    expect(
      branchOf({ branch: { launchId: "L1", branchIndex: 2 } } as VisitCompensationSite),
    ).toEqual({
      launchId: "L1",
      branchIndex: 2,
    });
  });
});

describe("entries-below.ts", () => {
  function ckpt(
    overrides: Partial<CheckpointEntries> & { executionId: string; namespace: string },
  ): CheckpointEntries {
    return {
      at: {},
      entries: [],
      ...overrides,
    };
  }

  it("collects entries of target and descendants regardless of input order, skips duplicates and unrelated nodes", () => {
    const targetEntry = entryOf("e-target");
    const childEntry = { ...entryOf("e-child"), executionId: "child-1" };
    const grandEntry = { ...entryOf("e-grand"), executionId: "grand-1" };
    const otherEntry = { ...entryOf("e-other"), executionId: "other-1" };
    const found: CheckpointEntries[] = [
      // intentionally out of depth order: grandchild before child before target
      ckpt({
        executionId: "grand-1",
        namespace: "a|b",
        entries: [grandEntry],
        child: {
          parentExecutionId: "child-1",
          launchedBy: { nodeId: "spawn-grand", visitNumber: 2 },
          itemIndex: 4,
        } as CheckpointEntries["child"],
      }),
      ckpt({
        executionId: "child-1",
        namespace: "a",
        entries: [childEntry],
        child: {
          parentExecutionId: "target-1",
          // no launchedBy -> falls back to launchingNodeOf(namespace), visitNumber 1
        } as CheckpointEntries["child"],
      }),
      // duplicate executionId already in ways -> skipped
      ckpt({
        executionId: "child-1",
        namespace: "a-dup",
        entries: [entryOf("dup")],
        child: { parentExecutionId: "target-1" } as CheckpointEntries["child"],
      }),
      // unrelated execution without parent or parent outside ways -> skipped
      ckpt({
        executionId: "other-1",
        namespace: "z",
        entries: [otherEntry],
      }),
      ckpt({
        executionId: "orphan-1",
        namespace: "q",
        entries: [entryOf("orphan")],
        child: { parentExecutionId: "missing" } as CheckpointEntries["child"],
      }),
      ckpt({
        executionId: "target-1",
        namespace: "",
        entries: [{ ...targetEntry, executionId: "target-1" }],
      }),
    ];

    const res = entriesBelow(found, "target-1");

    expect(res.has("target-1")).toBe(true);
    expect(res.has("child-1")).toBe(true);
    expect(res.has("grand-1")).toBe(true);
    expect(res.has("other-1")).toBe(false);
    expect(res.has("orphan-1")).toBe(false);
    expect(res.entries.map((e) => e.key)).toEqual(["e-target", "e-child", "e-grand"]);
    expect(res.covers(grandEntry)).toBe(true);
    expect(res.covers(otherEntry)).toBe(false);

    // target itself and unknown entries are returned unchanged
    const tPlaced = res.placed({ ...targetEntry, executionId: "target-1" });
    expect(tPlaced).toEqual({ ...targetEntry, executionId: "target-1" });
    expect(res.placed(otherEntry)).toBe(otherEntry);

    // child gets fallback launchedBy without itemIndex
    expect(res.placed(childEntry)).toStrictEqual({
      ...childEntry,
      childPath: ["a"],
      launchedBy: [{ executionId: "target-1", nodeId: "a", visitNumber: 1 }],
    });

    // grandchild gets accumulated childPath and launchedBy with itemIndex
    expect(res.placed(grandEntry)).toEqual({
      ...grandEntry,
      childPath: ["a", "b"],
      launchedBy: [
        { executionId: "target-1", nodeId: "a", visitNumber: 1 },
        { executionId: "child-1", nodeId: "spawn-grand", visitNumber: 2, itemIndex: 4 },
      ],
    });
  });

  it("handles missing child metadata safely when launchedBy falls back", () => {
    const childEntry = { ...entryOf("c1"), executionId: "c1" };
    const found: CheckpointEntries[] = [
      ckpt({ executionId: "root", namespace: "", entries: [] }),
      ckpt({
        executionId: "c1",
        namespace: "node-x:1",
        entries: [childEntry],
        child: { parentExecutionId: "root" } as CheckpointEntries["child"],
      }),
    ];
    const res = entriesBelow(found, "root");
    expect(res.placed(childEntry).launchedBy).toEqual([
      { executionId: "root", nodeId: "node-x", visitNumber: 1 },
    ]);
  });
});

describe("lost-step.ts", () => {
  function siteOf(
    overrides: Partial<{
      parts: CompensationParts | undefined;
      signal: AbortSignal | undefined;
      leaseExecutionId: string | undefined;
      branch: { launchId: string; index: number } | undefined;
    }> = {},
  ) {
    return {
      node: { id: "pay", declaration: {} },
      frame: {
        execution: {
          executionId: "exec-1",
          tenant: { tenantId: "acme" },
          lease:
            "leaseExecutionId" in overrides && overrides.leaseExecutionId === undefined
              ? undefined
              : { leaseExecutionId: overrides.leaseExecutionId ?? "root-1" },
          parent: undefined,
        },
        step: {
          nodeId: "pay",
          visitNumber: 2,
          component: { name: "pay-action" },
        },
      },
      parts: "parts" in overrides ? overrides.parts : ({ trees: {} } as CompensationParts),
      signal: overrides.signal,
      branch: overrides.branch,
    } as never;
  }

  it("returns undefined without trees, for non-undoable node, without lease, or non-failures", async () => {
    const err = new Error("boom");
    expect(await lossBehind(siteOf({ parts: undefined }), err)).toBeUndefined();
    expect(await lossBehind(siteOf({ leaseExecutionId: undefined }), err)).toBeUndefined();

    mocks.isUndoableNode.mockReturnValueOnce(false);
    expect(await lossBehind(siteOf(), err)).toBeUndefined();

    const ac = new AbortController();
    ac.abort();
    expect(await lossBehind(siteOf({ signal: ac.signal }), err)).toBeUndefined();
    expect(
      await lossBehind(siteOf(), fencedRefusalOf({ scopeKey: "acme:root-1", token: 1 })),
    ).toBeUndefined();
    expect(await lossBehind(siteOf(), new GraphInterrupt([]))).toBeUndefined();
    expect(mocks.unsettledLossOf).not.toHaveBeenCalled();
  });

  it("passes bound outboundCalls store (when both outboundCalls and effects.outboundCalls exist) and fencedEffects", async () => {
    const findAll = vi.fn().mockResolvedValue([]);
    const findByKey = vi.fn().mockResolvedValue(undefined);
    const fencedEffects = { markUndoBegun: vi.fn() };
    const outboundCalls: Partial<NonNullable<CompensationParts["outboundCalls"]>> = {
      findAllByTenantIdAndRootExecutionId: findAll,
    };
    const effectsCalls: Partial<NonNullable<CompensationParts["effects"]>["outboundCalls"]> = {
      findByKey,
    };
    const effects: Partial<NonNullable<CompensationParts["effects"]>> = {
      outboundCalls: effectsCalls as NonNullable<CompensationParts["effects"]>["outboundCalls"],
      fencedEffects,
    };
    const parts: Partial<CompensationParts> = {
      trees: {} as CompensationParts["trees"],
      outboundCalls: outboundCalls as CompensationParts["outboundCalls"],
      effects: effects as CompensationParts["effects"],
    };
    const err = new Error("boom");

    await lossBehind(
      siteOf({ parts: parts as CompensationParts, branch: { launchId: "L1", index: 3 } }),
      err,
    );

    const [passedParts, passedStep] = mocks.unsettledLossOf.mock.calls[0] as [
      {
        outboundCalls: {
          findAllByTenantIdAndRootExecutionId: () => Promise<unknown>;
          findByKey: () => Promise<unknown>;
        };
        fencedEffects: unknown;
      },
      {
        tree: typeof TREE;
        holderId: string;
        place: string;
        effect: unknown;
        at: unknown;
        error: unknown;
      },
    ];
    expect(passedParts.fencedEffects).toBe(fencedEffects);
    await passedParts.outboundCalls.findAllByTenantIdAndRootExecutionId();
    await passedParts.outboundCalls.findByKey();
    expect(findAll).toHaveBeenCalledOnce();
    expect(findByKey).toHaveBeenCalledOnce();
    expect(passedStep).toEqual({
      tree: { tenantId: TREE.tenantId, rootExecutionId: "exec-1" },
      holderId: "root-1",
      place: placeOf("exec-1", ["L1", 3]),
      effect: { name: "pay-action", executionId: "exec-1", step: "pay:2" },
      at: { nodeId: "pay", visitNumber: 2 },
      error: err,
    });
  });

  it("uses raw outboundCalls when effects or effects.outboundCalls is absent, and node.id/visitNumber without branch", async () => {
    const outboundCalls: Partial<NonNullable<CompensationParts["outboundCalls"]>> = {
      findAllByTenantIdAndRootExecutionId: vi.fn(),
    };
    const partsOnlyCalls: Partial<CompensationParts> = {
      trees: {} as CompensationParts["trees"],
      outboundCalls: outboundCalls as CompensationParts["outboundCalls"],
    };
    await lossBehind(siteOf({ parts: partsOnlyCalls as CompensationParts }), new Error("e1"));
    expect(mocks.unsettledLossOf.mock.calls[0]?.[0].outboundCalls).toBe(outboundCalls);
    expect(mocks.unsettledLossOf.mock.calls[0]?.[1].place).toBe(placeOf("exec-1", ["pay", 2]));

    const partsEffectsNoByKey: Partial<CompensationParts> = {
      trees: {} as CompensationParts["trees"],
      outboundCalls: undefined,
      effects: {} as CompensationParts["effects"],
    };
    await lossBehind(siteOf({ parts: partsEffectsNoByKey as CompensationParts }), new Error("e2"));
    expect(mocks.unsettledLossOf.mock.calls[1]?.[0].outboundCalls).toBeUndefined();

    const partsNoCallsWithByKey: Partial<CompensationParts> = {
      trees: {} as CompensationParts["trees"],
      outboundCalls: undefined,
      effects: asFixture<CompensationParts["effects"]>({
        outboundCalls: { findByKey: vi.fn() },
      }),
    };
    await lossBehind(
      siteOf({ parts: partsNoCallsWithByKey as CompensationParts }),
      new Error("e3"),
    );
    expect(mocks.unsettledLossOf.mock.calls[2]?.[0].outboundCalls).toBeUndefined();
  });

  it("passThroughHold throws hold error directly or loss error when unsettledLossOf returns one", async () => {
    const holdErr = new Error("hold");
    mocks.holdErrorOf.mockReturnValueOnce(holdErr);
    await expect(passThroughHold(siteOf(), holdErr)).rejects.toThrow(/hold/);

    const lossErr = new Error("loss");
    mocks.unsettledLossOf.mockResolvedValueOnce(lossErr);
    await expect(passThroughHold(siteOf(), new Error("orig"))).rejects.toThrow(/loss/);

    await expect(passThroughHold(siteOf(), new Error("plain"))).resolves.toBeUndefined();
  });
});

describe("visit-entries.ts extra cases", () => {
  function visitSite(overrides: Partial<VisitCompensationSite> = {}): VisitCompensationSite {
    const node: Partial<VisitCompensationSite["node"]> = {
      id: "pay" as VisitCompensationSite["node"]["id"],
      kind: ComponentKind.Action,
      component: "pay-action" as never,
    };
    return {
      node: node as VisitCompensationSite["node"],
      frame: {
        execution: {
          executionId: "exec-1",
          tenant: { tenantId: "acme" },
          parent: undefined,
        },
        step: {
          idempotencyKey: "k-step",
          nodeId: "pay",
          visitNumber: 1,
          component: { name: "pay-action" },
        },
      } as VisitCompensationSite["frame"],
      entries: [],
      scope: {},
      startedAt: new Date(0),
      endedAt: new Date(1000),
      ...overrides,
    };
  }

  it("madeWithoutUndo opens a committed entry only when at least one keyed effect is not declined", () => {
    mocks.stepEffectsOf.mockReturnValueOnce({ keyed: [] });
    expect(entriesOfVisit(visitSite())).toEqual([]);

    mocks.stepEffectsOf.mockReturnValueOnce({ keyed: [{ key: "b1", isDeclined: true }] });
    expect(entriesOfVisit(visitSite())).toEqual([]);

    mocks.stepEffectsOf.mockReturnValueOnce({
      keyed: [
        { key: "b1", isDeclined: true },
        { key: "b2", isDeclined: false },
      ],
    });
    const written = entriesOfVisit(visitSite({ failure: new Error("late-fail") }));
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      status: CompensationEntryStatus.Committed,
      isFailedStep: true,
    });
  });

  it("marks failed undoable step with isFailedStep: true when it left an effect", () => {
    mocks.undoOf.mockReturnValueOnce({
      action: { options: {} },
      compensator: { options: { name: "undo-pay", input: {} } },
    });
    const site = visitSite({ failure: new Error("late-fail") });
    noteEffect(site.frame, effectMadeBy(site.frame, "charge", "exec-1"));

    const written = entriesOfVisit(site);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      status: CompensationEntryStatus.Committed,
      isFailedStep: true,
    });
  });

  it("sets isUndoSettled when an undo action ran for a non-open entry", () => {
    const committed: CompensationEntry = {
      ...entryOf("done-entry"),
      status: CompensationEntryStatus.Committed,
    };
    mocks.lookedAtBy.mockReturnValue({ ranFor: "done-entry" });

    const written = entriesOfVisit(visitSite({ entries: [committed] }));
    expect(written).toEqual([{ ...committed, isUndoSettled: true }]);
  });
});
