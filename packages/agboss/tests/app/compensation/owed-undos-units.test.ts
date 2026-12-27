/**
 * #1843 (unwind-calls shard): unit tests for `owed-undos.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openedUndos } from "../../../src/app/compensation/owed-undos.js";
import type { TreeUndoSites } from "../../../src/app/compensation/tree-undo-sites.js";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { CompensationReason } from "../../../src/flow/compensation.js";
import { compensationKeyOf } from "../../../src/flow/context/idempotency.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import {
  keepUnknownEffects,
  unknownEffectsOf,
} from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { callKeyDigestUnder } from "../../../src/infrastructure/business-key-digest.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import type { OutboundCallRecord } from "../../../src/infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { entryOf } from "../../flow/runtime/fixtures/compensation-entries.js";
import { asFixture } from "../../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  recordedCallsListed: vi.fn(),
  cutOffStepsOf: vi.fn(),
  completedForUndo: vi.fn(),
  keptEntries: vi.fn(),
  undoSiteOf: vi.fn(),
}));

vi.mock("../../../src/app/compensation/recorded-calls.js", () => ({
  recordedCallsListed: mocks.recordedCallsListed,
}));
vi.mock("../../../src/app/compensation/cut-off-steps.js", () => ({
  cutOffStepsOf: mocks.cutOffStepsOf,
}));
vi.mock("../../../src/flow/runtime/compensation/completed-step.js", () => ({
  completedForUndo: mocks.completedForUndo,
}));
vi.mock("../../../src/app/compensation/kept-entries.js", () => ({
  keptEntries: mocks.keptEntries,
}));
vi.mock("../../../src/app/compensation/tree-undo-sites.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/compensation/tree-undo-sites.js")>()),
  undoSiteOf: mocks.undoSiteOf,
}));

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function callOf(overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord {
  return {
    tenantId: "acme",
    rootExecutionId: "root-1",
    executionId: "root-1",
    workflow: "root-wf",
    target: "payments",
    operation: "charge",
    name: "charge",
    idempotencyKey: "call-1",
    request: "{}",
    attempt: 1,
    attemptOwner: "owner-1",
    step: { nodeId: "pay", visitNumber: 1 },
    status: OutboundCallStatus.Completed,
    token: 1,
    leaseExecutionId: "root-1",
    recordedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function sitesOf(
  calls: readonly OutboundCallRecord[] | undefined,
  options: {
    trees?: InMemoryExecutionTreeRepository | undefined;
    outboundCalls?: boolean;
  } = {},
) {
  const repo = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const trees = "trees" in options ? options.trees : repo;
  const registry = new CompensationRegistry();
  const warn = vi.fn();
  const outboundCalls: Partial<
    NonNullable<NonNullable<TreeUndoSites["deps"]["compensation"]>["outboundCalls"]>
  > = {
    findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue(calls),
  };
  const compensation: Partial<NonNullable<TreeUndoSites["deps"]["compensation"]>> = {
    trees,
    registry,
    outboundCalls:
      options.outboundCalls === false
        ? undefined
        : (outboundCalls as NonNullable<TreeUndoSites["deps"]["compensation"]>["outboundCalls"]),
  };
  const deps: Partial<TreeUndoSites["deps"]> = {
    log: { warn } as never,
    compensation: compensation as TreeUndoSites["deps"]["compensation"],
  };
  const sites: Partial<TreeUndoSites> = {
    deps: deps as TreeUndoSites["deps"],
    state: STATE,
    checkpoint: {},
    ownerId: "alice",
    signal: new AbortController().signal,
    lease: { scopeKey: "acme:root-1" } as TreeUndoSites["lease"],
    reason: CompensationReason.ExecutionCancelled,
    namespaces: new Map([["root-1", ""]]),
    children: new Map(),
  };
  return { sites: sites as TreeUndoSites, trees: repo, registry, warn };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordedCallsListed.mockResolvedValue([]);
  mocks.undoSiteOf.mockReturnValue({ execution: { fingerprintKeys: undefined } });
  mocks.keptEntries.mockResolvedValue(undefined);
});

describe("openedUndos (#1843)", () => {
  it("returns empty when compensation or compensation trees are absent", async () => {
    const { sites } = sitesOf([callOf()], { trees: undefined });
    expect(await openedUndos(sites, [], [])).toEqual({ entries: [], byHand: [], usage: [] });

    const noComp = sitesOf([callOf()]);
    (noComp.sites.deps as { compensation: unknown }).compensation = undefined;
    expect(await openedUndos(noComp.sites, [], [])).toEqual({ entries: [], byHand: [], usage: [] });
    expect(mocks.recordedCallsListed).not.toHaveBeenCalled();
  });

  it("returns empty when outboundCalls store is absent despite owed effects", async () => {
    const { sites, trees } = sitesOf([callOf()], { outboundCalls: false });
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", undoOf: "s-1" },
    ]);

    expect(await openedUndos(sites, [], [])).toEqual({ entries: [], byHand: [], usage: [] });
    expect(mocks.cutOffStepsOf).not.toHaveBeenCalled();
  });

  it("skips effects already known, undo keys, passed unknown, missing undoOf, or needsUndoByHand", async () => {
    const { sites, trees } = sitesOf([callOf({ idempotencyKey: "c-no-undo" })]);
    mocks.recordedCallsListed.mockResolvedValue([
      { name: "manual", callId: "m-1", executionId: "root-1", needsUndoByHand: true },
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "no-undo", callId: "c-no-undo" },
      { name: "by-hand", callId: "c-hand", undoOf: "s-hand", needsUndoByHand: true },
      { name: "known-step", callId: "c-known", undoOf: "s-known" },
      { name: "undo-call", callId: "c-undo", undoOf: compensationKeyOf("s-known") },
      { name: "already-unknown", callId: "c-unk", undoOf: "s-unk" },
    ]);

    const opened = await openedUndos(sites, [entryOf("s-known")], [{ name: "x", undoOf: "s-unk" }]);

    expect(opened).toEqual({
      entries: [],
      byHand: [{ name: "manual", callId: "m-1", executionId: "root-1", needsUndoByHand: true }],
      usage: [],
    });
    expect(
      sites.deps.compensation?.outboundCalls?.findAllByTenantIdAndRootExecutionId,
    ).not.toHaveBeenCalled();
    expect(mocks.cutOffStepsOf).not.toHaveBeenCalled();
  });

  it("does not match an effect without callId against a completed call", async () => {
    const { sites, trees } = sitesOf([callOf({ idempotencyKey: "Stryker was here!" })]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", undoOf: "s-no-call" },
    ]);

    expect(await openedUndos(sites, [], [])).toEqual({ entries: [], byHand: [], usage: [] });
    expect(mocks.cutOffStepsOf).not.toHaveBeenCalled();
  });

  it("handles undefined outboundCalls result and pending-only calls without opening steps", async () => {
    const { sites, trees } = sitesOf(undefined);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", undoOf: "s-1" },
    ]);

    expect(await openedUndos(sites, [], [])).toEqual({ entries: [], byHand: [], usage: [] });

    const pending = sitesOf([callOf({ status: OutboundCallStatus.Pending })]);
    await keepUnknownEffects({ trees: pending.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", undoOf: "s-1" },
    ]);
    expect(await openedUndos(pending.sites, [], [])).toEqual({
      entries: [],
      byHand: [],
      usage: [],
    });
  });

  it("completes carried-out owed steps, records usage, writes registry, and keeps entries", async () => {
    const { sites, trees, registry } = sitesOf([
      callOf({ idempotencyKey: "call-1", executionId: "exec-1" }),
      callOf({ idempotencyKey: "call-2", executionId: "exec-1" }),
      callOf({
        idempotencyKey: "failed-other",
        executionId: "exec-1",
        status: OutboundCallStatus.Failed,
      }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "exec-1", [
      { name: "charge", callId: "call-1", executionId: "exec-1", undoOf: "step-1" },
      { name: "charge", callId: "call-2", executionId: "exec-1", undoOf: "step-1" },
    ]);
    const entry = entryOf("step-1");
    const cost = recordToolCost("charge", 0.5);
    mocks.cutOffStepsOf.mockResolvedValue(new Map([["step-1", { nodeId: "pay", visitNumber: 1 }]]));
    mocks.completedForUndo.mockImplementation(
      (site: { spent: (u: typeof cost) => void; onReadCalls: (keys: string[]) => void }) => {
        site.spent(cost);
        site.onReadCalls(["call-1", "call-2"]);
        return Promise.resolve(entry);
      },
    );

    const findByIdSpy = vi.spyOn(trees, "findByIdInTree");

    const opened = await openedUndos(sites, [], []);

    expect(opened).toEqual({ entries: [entry], byHand: [], usage: [cost] });
    expect(registry.entriesOf(TREE, () => true)).toEqual([entry]);
    expect(mocks.keptEntries).toHaveBeenCalledOnce();
    expect(mocks.undoSiteOf).toHaveBeenNthCalledWith(1, sites, { executionId: "exec-1" });
    expect(mocks.undoSiteOf).toHaveBeenNthCalledWith(2, sites, { executionId: "exec-1" });
    // only owedSteps reads unknown effects (2 keys: effects/0 and effects/1); keepUnknownEffects is not called when byHand is empty
    expect(findByIdSpy).toHaveBeenCalledTimes(2);
  });

  it("skips unread-effect check if outboundCalls returns undefined on the second read", async () => {
    const { sites, trees } = sitesOf([]);
    const outboundCalls = sites.deps.compensation?.outboundCalls;
    if (outboundCalls === undefined) throw new Error("expected outboundCalls");
    vi.spyOn(outboundCalls, "findAllByTenantIdAndRootExecutionId")
      .mockResolvedValueOnce([callOf({ idempotencyKey: "call-1" })])
      .mockResolvedValueOnce(asFixture<readonly OutboundCallRecord[]>(undefined));
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", executionId: "root-1", undoOf: "step-1" },
    ]);
    const entry = entryOf("step-1");
    mocks.cutOffStepsOf.mockResolvedValue(new Map([["step-1", { nodeId: "pay", visitNumber: 1 }]]));
    mocks.completedForUndo.mockResolvedValue(entry);

    const opened = await openedUndos(sites, [], []);
    expect(opened).toEqual({ entries: [entry], byHand: [], usage: [] });
  });

  it("returns undefined entry when step disappeared from checkpoint", async () => {
    const { sites, trees } = sitesOf([callOf()]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", executionId: "root-1", undoOf: "gone" },
    ]);
    mocks.cutOffStepsOf.mockResolvedValue(new Map());

    const opened = await openedUndos(sites, [], []);

    expect(opened).toEqual({ entries: [], byHand: [], usage: [] });
    expect(mocks.completedForUndo).not.toHaveBeenCalled();
  });

  it("marks step as needsUndoByHand when checkpoint is missing or re-run misses an effect", async () => {
    const { sites, trees, warn } = sitesOf([
      callOf({ idempotencyKey: "call-1" }),
      callOf({ idempotencyKey: "extra", name: "audit-write" }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", executionId: "root-1", undoOf: "step-1" },
      { name: "charge", callId: "call-1", executionId: "root-1", undoOf: "step-2" },
    ]);
    mocks.cutOffStepsOf.mockImplementation((_s: unknown, _id: string) =>
      Promise.resolve(new Map([["step-2", { nodeId: "pay", visitNumber: 1 }]])),
    );
    mocks.completedForUndo.mockImplementation((site: { onReadCalls: (keys: string[]) => void }) => {
      site.onReadCalls(["call-1"]);
      return Promise.resolve(entryOf("step-2"));
    });
    mocks.cutOffStepsOf
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(new Map([["step-2", { nodeId: "pay", visitNumber: 1 }]]));

    const opened = await openedUndos(sites, [], []);

    expect(opened.entries).toEqual([]);
    expect(opened.byHand).toEqual([
      {
        name: "charge",
        callId: "call-1",
        executionId: "root-1",
        undoOf: "step-1",
        needsUndoByHand: true,
      },
      {
        name: "charge",
        callId: "call-1",
        executionId: "root-1",
        undoOf: "step-2",
        needsUndoByHand: true,
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toBe("compensation.undo-not-learned");
    expect(warn.mock.calls[0]?.[1]).toContain("TypeError");
    expect(warn.mock.calls[0]?.[2]).toEqual({ executionId: "root-1", tenantId: "acme" });
    expect(warn.mock.calls[1]?.[1]).toContain("Error");
    const saved = await unknownEffectsOf({ trees, tree: TREE });
    expect(saved.effects.some((e) => e.needsUndoByHand === true && e.undoOf === "step-2")).toBe(
      true,
    );
  });

  it("ignores unread effects that belong to another step sharing the same node and visit", async () => {
    const keyA = "step-a";
    const keyB = "step-b";
    const digestA = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyA,
    });
    const digestB = callKeyDigestUnder("prev", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyB,
    });
    mocks.undoSiteOf.mockReturnValue({
      execution: { fingerprintKeys: { current: "curr", previous: "prev" } },
    });
    const { sites, trees } = sitesOf([
      callOf({ idempotencyKey: digestA, name: "charge" }),
      // belongs to sibling step-b -> ignored for step-a
      callOf({ idempotencyKey: digestB, name: "charge" }),
      // belongs to a different execution -> ignored
      callOf({ idempotencyKey: "other-exec", executionId: "exec-other", name: "charge" }),
      // belongs to a different visit -> ignored
      callOf({ idempotencyKey: "other-visit", step: { nodeId: "pay", visitNumber: 2 } }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: digestA, executionId: "root-1", undoOf: keyA },
    ]);
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        [keyA, { nodeId: "pay", visitNumber: 1 }],
        [keyB, { nodeId: "pay", visitNumber: 1 }],
        ["other-node", { nodeId: "other", visitNumber: 1 }],
      ]),
    );
    const entry = entryOf(keyA);
    mocks.completedForUndo.mockImplementation((site: { onReadCalls: (keys: string[]) => void }) => {
      site.onReadCalls([digestA]);
      return Promise.resolve(entry);
    });

    const opened = await openedUndos(sites, [], []);

    expect(opened.entries).toEqual([entry]);
    expect(opened.byHand).toEqual([]);
  });

  it("treats a business-keyed effect that matches neither sibling as possibly belonging to stepKey", async () => {
    const keyA = "step-a";
    const keyB = "step-b";
    const digestA = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyA,
    });
    mocks.undoSiteOf.mockReturnValue({
      execution: { fingerprintKeys: { current: "curr" } },
    });
    const { sites, trees, warn } = sitesOf([
      callOf({ idempotencyKey: digestA, name: "charge" }),
      callOf({ idempotencyKey: "biz-key", name: "charge" }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: digestA, executionId: "root-1", undoOf: keyA },
    ]);
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        [keyA, { nodeId: "pay", visitNumber: 1 }],
        [keyB, { nodeId: "pay", visitNumber: 1 }],
      ]),
    );
    mocks.completedForUndo.mockImplementation((site: { onReadCalls: (keys: string[]) => void }) => {
      site.onReadCalls([digestA]);
      return Promise.resolve(entryOf(keyA));
    });

    const opened = await openedUndos(sites, [], []);

    expect(opened.entries).toEqual([]);
    expect(opened.byHand).toHaveLength(1);
    expect(opened.byHand[0]?.needsUndoByHand).toBe(true);
    expect(warn.mock.calls[0]?.[1]).toContain(": Error.");
  });

  it("flags an unread effect matching stepKey even when a sibling shares the same node and visit", async () => {
    const keyA = "step-a";
    const keyB = "step-b";
    const digestA = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyA,
    });
    const digestB = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyB,
    });
    mocks.undoSiteOf.mockReturnValue({
      execution: { fingerprintKeys: { current: "curr" } },
    });
    const { sites, trees, warn } = sitesOf([
      callOf({ idempotencyKey: digestB, name: "charge" }),
      callOf({ idempotencyKey: digestA, name: "charge" }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: digestB, executionId: "root-1", undoOf: keyA },
    ]);
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        [keyA, { nodeId: "pay", visitNumber: 1 }],
        [keyB, { nodeId: "pay", visitNumber: 1 }],
      ]),
    );
    mocks.completedForUndo.mockImplementation((site: { onReadCalls: (keys: string[]) => void }) => {
      site.onReadCalls([digestB]);
      return Promise.resolve(entryOf(keyA));
    });

    const opened = await openedUndos(sites, [], []);

    expect(opened.entries).toEqual([]);
    expect(opened.byHand).toHaveLength(1);
    expect(opened.byHand[0]?.needsUndoByHand).toBe(true);
    expect(warn.mock.calls[0]?.[1]).toContain(": Error.");
  });

  it("excludes steps of other nodes or visits from nearKeys when checking unread effects", async () => {
    const keyA = "step-a";
    const otherNodeKey = "other-node";
    const otherVisitKey = "other-visit";
    const digestOtherNode = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: otherNodeKey,
    });
    const digestOtherVisit = callKeyDigestUnder("curr", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: otherVisitKey,
    });
    mocks.undoSiteOf.mockReturnValue({
      execution: { fingerprintKeys: { current: "curr" } },
    });

    for (const unreadDigest of [digestOtherNode, digestOtherVisit]) {
      const { sites, trees, warn } = sitesOf([
        callOf({ idempotencyKey: "read-1", name: "charge" }),
        callOf({ idempotencyKey: unreadDigest, name: "charge" }),
      ]);
      await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
        { name: "charge", callId: "read-1", executionId: "root-1", undoOf: keyA },
      ]);
      mocks.cutOffStepsOf.mockResolvedValue(
        new Map([
          [keyA, { nodeId: "pay", visitNumber: 1 }],
          [otherNodeKey, { nodeId: "other", visitNumber: 1 }],
          [otherVisitKey, { nodeId: "pay", visitNumber: 2 }],
        ]),
      );
      mocks.completedForUndo.mockImplementation(
        (site: { onReadCalls: (keys: string[]) => void }) => {
          site.onReadCalls(["read-1"]);
          return Promise.resolve(entryOf(keyA));
        },
      );

      const opened = await openedUndos(sites, [], []);

      expect(opened.entries).toEqual([]);
      expect(opened.byHand).toHaveLength(1);
      expect(warn.mock.calls[0]?.[1]).toContain(": Error.");
    }
  });

  it("rethrows handover errors instead of marking needsUndoByHand", async () => {
    const { sites, trees } = sitesOf([callOf()]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "call-1", executionId: "root-1", undoOf: "step-1" },
    ]);
    mocks.cutOffStepsOf.mockResolvedValue(new Map([["step-1", { nodeId: "pay", visitNumber: 1 }]]));
    const handover = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    mocks.completedForUndo.mockRejectedValue(handover);

    await expect(openedUndos(sites, [], [])).rejects.toBe(handover);
  });
});
