/**
 * #1843 (unwind-calls shard): unit tests for `recorded-calls.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordedCallsListed } from "../../../src/app/compensation/recorded-calls.js";
import type { TreeUndoSites } from "../../../src/app/compensation/tree-undo-sites.js";
import { CompensationReason } from "../../../src/flow/compensation.js";
import { idempotencyKeyOf } from "../../../src/flow/context/idempotency.js";
import {
  keepUnknownEffects,
  unknownEffectsOf,
} from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { cutOffByCancelKey } from "../../../src/flow/runtime/unknown-calls.js";
import { callKeyDigestUnder } from "../../../src/infrastructure/business-key-digest.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import type { OutboundCallRecord } from "../../../src/infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";

const mocks = vi.hoisted(() => ({
  cutOffStepsOf: vi.fn(),
  undoOf: vi.fn(),
  undoSiteOf: vi.fn(),
}));

vi.mock("../../../src/app/compensation/cut-off-steps.js", () => ({
  cutOffStepsOf: mocks.cutOffStepsOf,
}));
vi.mock("../../../src/flow/analyse/compensation.js", () => ({
  undoOf: mocks.undoOf,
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
    status: OutboundCallStatus.Pending,
    token: 1,
    leaseExecutionId: "root-1",
    recordedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

function stepOf(overrides: Record<string, unknown> = {}) {
  return {
    node: { id: "pay", component: "pay-action", kind: ComponentKind.Action },
    nodeId: "pay",
    visitNumber: 1,
    copyNumber: 1,
    state: {},
    ...overrides,
  };
}

function sitesOf(
  calls: readonly OutboundCallRecord[],
  options: {
    trees?: InMemoryExecutionTreeRepository | undefined;
    outboundCalls?: boolean;
    pause?: boolean;
    nodes?: ReadonlyMap<string, unknown>;
    childDepsOf?: (name: unknown) => unknown;
    configName?: string;
    logWarn?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const repo = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const trees = "trees" in options ? options.trees : repo;
  const warn = options.logWarn ?? vi.fn();
  const nodes =
    options.nodes ??
    new Map([
      ["pay", { id: "pay", kind: ComponentKind.Action, component: "pay-action" }],
      ["plain", { id: "plain", kind: ComponentKind.Action, component: "plain-action" }],
    ]);
  const outboundCalls: Partial<
    NonNullable<NonNullable<TreeUndoSites["deps"]["compensation"]>["outboundCalls"]>
  > = {
    findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue(calls),
  };
  const compensation: Partial<NonNullable<TreeUndoSites["deps"]["compensation"]>> = {
    trees,
    outboundCalls:
      options.outboundCalls === false
        ? undefined
        : (outboundCalls as NonNullable<TreeUndoSites["deps"]["compensation"]>["outboundCalls"]),
  };
  const graph: Partial<TreeUndoSites["deps"]["graph"]> = {
    nodes: nodes as TreeUndoSites["deps"]["graph"]["nodes"],
  };
  const deps: Partial<TreeUndoSites["deps"]> = {
    config: { name: options.configName ?? "root-wf" } as TreeUndoSites["deps"]["config"],
    graph: graph as TreeUndoSites["deps"]["graph"],
    childDepsOf: options.childDepsOf as TreeUndoSites["deps"]["childDepsOf"],
    pause:
      options.pause === false
        ? undefined
        : ({ checkpointer: {} } as TreeUndoSites["deps"]["pause"]),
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
  return { sites: sites as TreeUndoSites, trees: repo, warn };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.undoOf.mockImplementation((component: unknown) =>
    component === "pay-action" || component === "child-pay" ? "undo-fn" : undefined,
  );
  mocks.undoSiteOf.mockReturnValue({ execution: { fingerprintKeys: undefined } });
  mocks.cutOffStepsOf.mockResolvedValue(undefined);
});

describe("recordedCallsListed (#1843)", () => {
  it("returns empty when compensation, trees, or outboundCalls is absent", async () => {
    const empty = sitesOf([callOf()], { trees: undefined });
    const noCalls = sitesOf([callOf()], { outboundCalls: false });
    const noComp = sitesOf([callOf()]);
    (noComp.sites.deps as { compensation: unknown }).compensation = undefined;

    expect(await recordedCallsListed(empty.sites)).toEqual([]);
    expect(await recordedCallsListed(noCalls.sites)).toEqual([]);
    expect(await recordedCallsListed(noComp.sites)).toEqual([]);
  });

  it("ignores failed calls, not-executed settlements, hold notices, and already listed calls", async () => {
    const { sites, trees } = sitesOf([
      callOf({ idempotencyKey: "failed", status: OutboundCallStatus.Failed }),
      callOf({
        idempotencyKey: "failed-executed",
        status: OutboundCallStatus.Failed,
        settlement: { outcome: "executed" } as OutboundCallRecord["settlement"],
      }),
      callOf({
        idempotencyKey: "settled-no",
        status: OutboundCallStatus.Completed,
        settlement: { outcome: "not-executed" } as OutboundCallRecord["settlement"],
      }),
      callOf({
        idempotencyKey: "notice",
        name: "hold-notice",
        step: { nodeId: "hold-policy", visitNumber: 1 },
      }),
      callOf({ idempotencyKey: "already" }),
      // hold-notice name on a non-hold-policy node IS kept
      callOf({ idempotencyKey: "real-call", name: "hold-notice" }),
      // non-hold-notice call on hold-policy node IS kept
      callOf({
        idempotencyKey: "real-on-hold-node",
        name: "charge",
        step: { nodeId: "hold-policy", visitNumber: 1 },
      }),
    ]);
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "already", executionId: "root-1" },
    ]);
    // mark pay:1 cut off so failed / failed-executed would be reported if not filtered out
    await trees.saveIfAbsentInTree(
      TREE,
      cutOffByCancelKey(idempotencyKeyOf({ executionId: "root-1", nodeId: "pay", visitNumber: 1 })),
      true,
    );

    const byHand = await recordedCallsListed(sites);

    expect(byHand).toEqual([
      { name: "hold-notice", callId: "real-call", executionId: "root-1", needsUndoByHand: true },
      { name: "charge", callId: "real-on-hold-node", executionId: "root-1", needsUndoByHand: true },
    ]);
  });

  it("returns nothing when checkpoint is missing and pause is disabled", async () => {
    const { sites, warn } = sitesOf([callOf()], { pause: false });

    expect(await recordedCallsListed(sites)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("handles missing checkpoints for root, child, cyclic graph, unknown node, and plain action", async () => {
    const childDeps = {
      config: { name: "child-wf" },
      graph: {
        nodes: new Map([
          [
            "child-pay-node",
            { id: "child-pay-node", kind: ComponentKind.Action, component: "child-pay" },
          ],
          [
            "child-plain-node",
            { id: "child-plain-node", kind: ComponentKind.Action, component: "plain-action" },
          ],
          ["self-ref", { id: "self-ref", kind: ComponentKind.Workflow, component: "root-wf" }],
        ]),
      },
      childDepsOf: (name: unknown): unknown => (name === "root-wf" ? rootRef : undefined),
    };
    const rootNodes = new Map([
      ["pay", { id: "pay", kind: ComponentKind.Action, component: "pay-action" }],
      ["plain", { id: "plain", kind: ComponentKind.Action, component: "plain-action" }],
      ["child-node", { id: "child-node", kind: ComponentKind.Workflow, component: "child-wf" }],
      ["missing-wf", { id: "missing-wf", kind: ComponentKind.Workflow, component: "gone-wf" }],
    ]);
    const calls = [
      // answered without cut-off mark -> skipped
      callOf({ idempotencyKey: "ans-unmarked", status: OutboundCallStatus.Completed }),
      // answered WITH cut-off mark on undoable action -> byHand
      callOf({
        idempotencyKey: "ans-marked",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "pay", visitNumber: 2 },
      }),
      // settled as executed -> in doubt -> byHand
      callOf({
        idempotencyKey: "settled-yes",
        status: OutboundCallStatus.Completed,
        settlement: { outcome: "executed" } as OutboundCallRecord["settlement"],
      }),
      // plain action without undo -> skipped
      callOf({ idempotencyKey: "plain-1", step: { nodeId: "plain", visitNumber: 1 } }),
      // undefined workflow resolves to root deps -> plain action has no undo -> skipped
      callOf({
        idempotencyKey: "plain-no-wf",
        workflow: undefined as never,
        step: { nodeId: "plain", visitNumber: 1 },
      }),
      // node absent from graph -> fail closed (may have undo) -> byHand
      callOf({ idempotencyKey: "unknown-node", step: { nodeId: "ghost", visitNumber: 1 } }),
      // child workflow found recursively -> undoable -> byHand
      callOf({
        idempotencyKey: "child-1",
        executionId: "child-exec",
        workflow: "child-wf",
        step: { nodeId: "child-pay-node", visitNumber: 1 },
      }),
      // child workflow found recursively -> plain action without undo -> skipped
      callOf({
        idempotencyKey: "child-plain-1",
        executionId: "child-exec",
        workflow: "child-wf",
        step: { nodeId: "child-plain-node", visitNumber: 1 },
      }),
      // workflow not found (terminates cycle) -> node undefined -> fail closed -> byHand
      callOf({
        idempotencyKey: "missing-wf-call",
        executionId: "gone-exec",
        workflow: "no-such-wf",
        step: { nodeId: "pay", visitNumber: 1 },
      }),
    ];
    const { sites, trees, warn } = sitesOf(calls, {
      nodes: rootNodes,
      childDepsOf: (name) => {
        if (name === "pay-action" || name === "plain-action") {
          throw new Error("childDepsOf must not be called for actions");
        }
        return name === "child-wf" ? childDeps : undefined;
      },
    });
    const rootRef = sites.deps;
    const markedStep = idempotencyKeyOf({
      executionId: "root-1",
      nodeId: "pay",
      visitNumber: 2,
    });
    await trees.saveIfAbsentInTree(TREE, cutOffByCancelKey(markedStep), true);

    const byHand = await recordedCallsListed(sites);

    expect(byHand.map((each) => each.callId)).toEqual([
      "ans-marked",
      "settled-yes",
      "unknown-node",
      "child-1",
      "missing-wf-call",
    ]);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(warn.mock.calls[0]?.[0]).toBe("compensation.undo-not-learned");
    expect(warn.mock.calls[0]?.[1]).toContain("missing-checkpoint");
    expect(warn.mock.calls[0]?.[1]).toContain("ans-marked");
    expect(warn.mock.calls[0]?.[1]).toContain("root-1");
    expect(warn.mock.calls[0]?.[2]).toEqual({ executionId: "root-1", tenantId: "acme" });
    expect((await unknownEffectsOf({ trees, tree: TREE })).effects.map((e) => e.callId)).toEqual([
      "ans-marked",
      "settled-yes",
      "unknown-node",
      "child-1",
      "missing-wf-call",
    ]);
  });

  it("matches calls to steps using current and previous fingerprint secrets, falling back when none match", async () => {
    const keyA = "step-key-a";
    const keyB = "step-key-b";
    const digestA = callKeyDigestUnder("prev-secret", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyA,
    });
    const digestB = callKeyDigestUnder("curr-secret", {
      tenantId: "acme",
      name: "charge",
      idempotencyKey: keyB,
    });
    mocks.undoSiteOf.mockReturnValue({
      execution: { fingerprintKeys: { current: "curr-secret", previous: "prev-secret" } },
    });
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        [keyA, stepOf()],
        [keyB, stepOf()],
        ["step-plain", stepOf({ node: { id: "pay", component: "plain-action" } })],
        ["other-visit", stepOf({ visitNumber: 2 })],
        ["other-node", stepOf({ nodeId: "ship" })],
      ]),
    );
    const { sites, trees } = sitesOf([
      callOf({ idempotencyKey: digestA }),
      callOf({ idempotencyKey: digestB }),
      callOf({ idempotencyKey: "business-key" }),
    ]);

    const byHand = await recordedCallsListed(sites);

    expect(byHand).toEqual([]);
    const { effects } = await unknownEffectsOf({ trees, tree: TREE });
    expect(effects).toEqual([
      { name: "charge", callId: digestA, executionId: "root-1", undoOf: keyA },
      { name: "charge", callId: digestB, executionId: "root-1", undoOf: keyB },
      { name: "charge", callId: "business-key", executionId: "root-1", undoOf: keyA },
      { name: "charge", callId: "business-key", executionId: "root-1", undoOf: keyB },
    ]);
    expect(mocks.undoSiteOf).toHaveBeenCalledWith(sites, { executionId: "root-1" });
  });

  it("does not narrow candidates when fingerprint secrets are absent", async () => {
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        ["k1", stepOf()],
        ["k2", stepOf()],
      ]),
    );
    const { sites, trees } = sitesOf([callOf({ idempotencyKey: "any" })]);

    await recordedCallsListed(sites);

    const { effects } = await unknownEffectsOf({ trees, tree: TREE });
    expect(effects.map((each) => each.undoOf)).toEqual(["k1", "k2"]);
  });

  it("handles answered calls according to errorWrite and cutOffByCancelKey marks", async () => {
    mocks.cutOffStepsOf.mockResolvedValue(
      new Map([
        ["no-error", stepOf({ nodeId: "n1" })],
        ["stop-error", stepOf({ nodeId: "n2", errorWrite: { name: "AbortError" } })],
        ["held-error", stepOf({ nodeId: "n3", errorWrite: { name: "HeldStepError" } })],
        ["own-error-marked", stepOf({ nodeId: "n4", errorWrite: { name: "DomainError" } })],
        ["own-error-unmarked", stepOf({ nodeId: "n5", errorWrite: { name: "DomainError" } })],
      ]),
    );
    const { sites, trees } = sitesOf([
      callOf({
        idempotencyKey: "c1",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "n1", visitNumber: 1 },
      }),
      callOf({
        idempotencyKey: "c2",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "n2", visitNumber: 1 },
      }),
      callOf({
        idempotencyKey: "c3",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "n3", visitNumber: 1 },
      }),
      callOf({
        idempotencyKey: "c4",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "n4", visitNumber: 1 },
      }),
      callOf({
        idempotencyKey: "c5",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "n5", visitNumber: 1 },
      }),
      // pending call on step with own unmarked error -> still owed because it was in doubt
      callOf({
        idempotencyKey: "c5-pending",
        status: OutboundCallStatus.Pending,
        step: { nodeId: "n5", visitNumber: 1 },
      }),
      // answered call matching NO cut-off step -> nothing kept (found.owed empty)
      callOf({
        idempotencyKey: "c6",
        executionId: "exec-empty",
        status: OutboundCallStatus.Completed,
        step: { nodeId: "missing", visitNumber: 1 },
      }),
    ]);
    await trees.saveIfAbsentInTree(TREE, cutOffByCancelKey("own-error-marked"), true);
    const findByIdSpy = vi.spyOn(trees, "findByIdInTree");

    await recordedCallsListed(sites);

    const { effects } = await unknownEffectsOf({ trees, tree: TREE });
    expect(effects).toEqual([
      { name: "charge", callId: "c1", executionId: "root-1", undoOf: "no-error" },
      { name: "charge", callId: "c2", executionId: "root-1", undoOf: "stop-error" },
      { name: "charge", callId: "c3", executionId: "root-1", undoOf: "held-error" },
      { name: "charge", callId: "c4", executionId: "root-1", undoOf: "own-error-marked" },
      { name: "charge", callId: "c5-pending", executionId: "root-1", undoOf: "own-error-unmarked" },
    ]);
    // 1 initial unknownEffectsOf + 2 cut-off mark checks (c4, c5) + 3 keepUnknownEffects reads (root-1: 1 before save, 2 after) + 0 for exec-empty + 2 final unknownEffectsOf
    expect(findByIdSpy).toHaveBeenCalledTimes(8);
  });

  it("handles missing-checkpoint call with undefined workflow name by using root deps", async () => {
    const { sites } = sitesOf([callOf({ idempotencyKey: "no-wf", workflow: undefined as never })]);

    const byHand = await recordedCallsListed(sites);

    expect(byHand).toEqual([
      { name: "charge", callId: "no-wf", executionId: "root-1", needsUndoByHand: true },
    ]);
  });

  it("handles workflow node without childDepsOf and keeps searching sibling child workflows", async () => {
    const noChildDeps = sitesOf([callOf({ idempotencyKey: "miss", workflow: "other-wf" })], {
      nodes: new Map([
        ["child-node", { id: "child-node", kind: ComponentKind.Workflow, component: "child-wf" }],
      ]),
      childDepsOf: undefined,
    });
    expect(await recordedCallsListed(noChildDeps.sites)).toEqual([
      { name: "charge", callId: "miss", executionId: "root-1", needsUndoByHand: true },
    ]);

    const childA = {
      config: { name: "child-a" },
      graph: { nodes: new Map() },
    };
    const targetWf = {
      config: { name: "target-wf" },
      graph: {
        nodes: new Map([
          ["plain", { id: "plain", kind: ComponentKind.Action, component: "plain-action" }],
        ]),
      },
    };
    const childB = {
      config: { name: "child-b" },
      graph: {
        nodes: new Map([
          ["nested", { id: "nested", kind: ComponentKind.Workflow, component: "target-wf" }],
        ]),
      },
      childDepsOf: (name: unknown): unknown => (name === "target-wf" ? targetWf : undefined),
    };
    const siblings = sitesOf(
      [
        callOf({
          idempotencyKey: "plain-in-second-child",
          workflow: "target-wf",
          step: { nodeId: "plain", visitNumber: 1 },
        }),
      ],
      {
        nodes: new Map([
          ["first", { id: "first", kind: ComponentKind.Workflow, component: "child-a" }],
          ["second", { id: "second", kind: ComponentKind.Workflow, component: "child-b" }],
        ]),
        childDepsOf: (name) => {
          if (name === "child-a") return childA;
          if (name === "child-b") return childB;
          return undefined;
        },
      },
    );
    expect(await recordedCallsListed(siblings.sites)).toEqual([]);
  });
});
