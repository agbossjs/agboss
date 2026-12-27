/**
 * #1850 — unit tests for `effects-under-way.ts`: `TOLD_TO_STOP`, `HELD_AT_STEP`, `isEnd`,
 * `endedTasksAt`, `taskAt`, `underWayIn`, `ownOf`, `runEffectsOf`, and `childEffectsOf`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  childEffectsOf,
  HELD_AT_STEP,
  runEffectsOf,
  TOLD_TO_STOP,
} from "../../src/app/remote/effects-under-way.js";
import { CompensationEntryStatus } from "../../src/flow/compensation.js";
import {
  recordDeclaration,
  type ComponentDeclaration,
} from "../../src/flow/decorators/declaration.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { placeOf, stepTextOf } from "../../src/flow/runtime/compensation/step-place.js";
import type { CheckpointTuple } from "../../src/langchain-adapter/checkpoints.js";
import type { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const READING_GRAPH = vi.hoisted(() => ({ getState: vi.fn() }));
vi.mock("../../src/run/run-budgets.js", () => ({
  readingGraphOf: () => READING_GRAPH,
}));

const DECODED = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../../src/flow/runtime/remote/remote-child-run.js", () => ({
  decodedRun: (...args: unknown[]) => DECODED.fn(...args) as Promise<{ thread: string }>,
}));

const ROOT = "root-1";
const CHILD = "child-1";
const OTHER = "child-2";
const TENANT = "acme";

const undoableDeps = (nodeName = "pay", actionName = "pay-action") => {
  class RefundAction {
    readonly kind = "refund";
  }
  class PayAction {
    readonly kind = "pay";
  }
  recordDeclaration(
    RefundAction,
    asFixture<ComponentDeclaration>({
      kind: ComponentKind.Action,
      options: { name: "refund-action", description: "refund" },
    }),
  );
  recordDeclaration(
    PayAction,
    asFixture<ComponentDeclaration>({
      kind: ComponentKind.Action,
      options: { name: actionName, description: "pay", compensateWith: RefundAction },
    }),
  );
  return asFixture<Parameters<typeof runEffectsOf>[0]["deps"]>({
    graph: {
      type: "root",
      nodes: new Map([[nodeName, { component: PayAction }]]),
    },
    childDepsOf: () => undefined,
  });
};

const tupleOf = (
  namespace: string,
  executionId: string,
  pendingWrites: CheckpointTuple["pendingWrites"] = [],
  compensations: readonly unknown[] = [],
  isRoot = executionId === ROOT && namespace === "",
): CheckpointTuple =>
  asFixture<CheckpointTuple>({
    config: {
      configurable: { thread_id: "t-1", checkpoint_ns: namespace, checkpoint_id: "cp-1" },
    },
    checkpoint: {
      channel_values: isRoot
        ? { runId: ROOT, compensations }
        : { child: { executionId, rootExecutionId: ROOT }, compensations },
    },
    pendingWrites,
  });

function saverOf(
  tuples: readonly CheckpointTuple[],
  getTuple: BaseCheckpointSaver["getTuple"] = (cfg) => {
    const ns = (cfg.configurable as { checkpoint_ns?: string } | undefined)?.checkpoint_ns ?? "";
    return Promise.resolve(
      tuples.find(
        (t) =>
          (t.config.configurable as { checkpoint_ns?: string } | undefined)?.checkpoint_ns === ns,
      ),
    );
  },
): BaseCheckpointSaver {
  return asFixture<BaseCheckpointSaver>({
    async *list() {
      for (const tuple of tuples) yield tuple;
    },
    getTuple,
  });
}

describe("#1850: effects-under-way", () => {
  it("keeps tasks without an ending write, and treats __resume__, TOLD_TO_STOP and HELD_AT_STEP as non-ending", async () => {
    const allNonEnding = [...TOLD_TO_STOP, ...HELD_AT_STEP];
    expect(TOLD_TO_STOP.size).toBe(8);
    expect(HELD_AT_STEP.size).toBe(10);

    for (const errName of allNonEnding) {
      const saver = saverOf([tupleOf("", ROOT, [["t-1", "__error__", { name: errName }]])]);
      READING_GRAPH.getState.mockResolvedValue({
        values: {},
        tasks: [{ id: "t-1", name: "pay", interrupts: [] }],
      });
      const res = await runEffectsOf(
        {
          deps: undoableDeps(),
          saver,
          tenantId: TENANT,
          thread: "t-1",
          executionId: ROOT,
          rootExecutionId: ROOT,
        },
        new Set(),
      );
      expect(res.underWay, errName as string).toHaveLength(1);
    }

    // __resume__ is not an end; non-error channel is an end; real error / null / string / nameless object are ends
    const writes: NonNullable<CheckpointTuple["pendingWrites"]> = [
      ["t-resume", "__resume__", "answer"],
      ["t-out", "output", { name: "AbortError" }],
      ["t-err", "__error__", { name: "RealError" }],
      ["t-null", "__error__", null],
      ["t-str", "__error__", "boom"],
      ["t-empty", "__error__", {}],
    ];
    const saver = saverOf([tupleOf("", ROOT, writes)]);
    READING_GRAPH.getState.mockResolvedValue({
      values: {},
      tasks: [
        { id: "t-resume", name: "pay", interrupts: [] },
        { id: "t-out", name: "pay", interrupts: [] },
        { id: "t-err", name: "pay", interrupts: [] },
        { id: "t-null", name: "pay", interrupts: [] },
        { id: "t-str", name: "pay", interrupts: [] },
        { id: "t-empty", name: "pay", interrupts: [] },
        { id: "t-int", name: "pay", interrupts: [{ value: "ask" }] },
        { id: "t-open", name: "pay", interrupts: [] },
      ],
    });
    const res = await runEffectsOf(
      {
        deps: undoableDeps(),
        saver,
        tenantId: TENANT,
        thread: "t-1",
        executionId: ROOT,
        rootExecutionId: ROOT,
      },
      new Set(),
    );
    expect(res.underWay).toHaveLength(2);
  });

  it("handles missing tuple or undefined pendingWrites without falsely marking task 'S' ended", async () => {
    READING_GRAPH.getState.mockResolvedValue({
      values: {},
      tasks: [{ id: "S", name: "pay", interrupts: [] }],
    });

    const missing = saverOf([tupleOf("", ROOT)], () => Promise.resolve(undefined));
    const resMissing = await runEffectsOf(
      {
        deps: undoableDeps(),
        saver: missing,
        tenantId: TENANT,
        thread: "t-1",
        executionId: ROOT,
        rootExecutionId: ROOT,
      },
      new Set(),
    );
    expect(resMissing.underWay).toHaveLength(1);

    const undefWrites = saverOf([tupleOf("", ROOT)], () =>
      Promise.resolve(asFixture<CheckpointTuple>({ pendingWrites: undefined })),
    );
    const resUndef = await runEffectsOf(
      {
        deps: undoableDeps(),
        saver: undefWrites,
        tenantId: TENANT,
        thread: "t-1",
        executionId: ROOT,
        rootExecutionId: ROOT,
      },
      new Set(),
    );
    expect(resUndef.underWay).toHaveLength(1);
  });

  it("computes place and step for normal tasks and launch branches, and falls back when launch is null or mismatched", async () => {
    const saver = saverOf([tupleOf("", ROOT)]);

    // Launch matching branch
    READING_GRAPH.getState.mockResolvedValue({
      values: {
        launch: {
          launchId: "L1",
          branches: [{ node: "pay", index: 3, nodeId: "pay-item", visitNumber: 2 }],
        },
        visits: { pay: 4 },
      },
      tasks: [{ id: "t-1", name: "pay", path: ["__pregel_push", 0], interrupts: [] }],
    });
    const launched = await runEffectsOf(
      {
        deps: undoableDeps(),
        saver,
        tenantId: TENANT,
        thread: "t-1",
        executionId: ROOT,
        rootExecutionId: ROOT,
      },
      new Set(),
    );
    expect(launched.underWay).toEqual([
      {
        place: placeOf(ROOT, ["L1", 3]),
        effect: { name: "pay-action", executionId: ROOT, step: stepTextOf("pay-item", 2) },
      },
    ]);

    // Launch mismatch, launch null, non-number path[1], undefined path, undefined visits
    for (const [values, path] of [
      [{ launch: null, visits: undefined }, ["__pregel_push", 0]],
      [
        {
          launch: {
            launchId: "L1",
            branches: [{ node: "other", index: 3, nodeId: "other-item", visitNumber: 2 }],
          },
          visits: { pay: 1 },
        },
        ["__pregel_push", 0],
      ],
      [
        {
          launch: {
            launchId: "L1",
            branches: [{ node: "pay", index: 3, nodeId: "pay-item", visitNumber: 2 }],
          },
        },
        ["__pregel_push", "0"],
      ],
      [{ launch: undefined }, undefined],
    ] as const) {
      READING_GRAPH.getState.mockResolvedValue({
        values,
        tasks: [{ id: "t-1", name: "pay", path, interrupts: [] }],
      });
      const res = await runEffectsOf(
        {
          deps: undoableDeps(),
          saver,
          tenantId: TENANT,
          thread: "t-1",
          executionId: ROOT,
          rootExecutionId: ROOT,
        },
        new Set(),
      );
      const expectedVisit =
        "visits" in values && values.visits !== undefined ? values.visits.pay + 1 : 1;
      expect(res.underWay).toEqual([
        {
          place: placeOf(ROOT, ["pay", expectedVisit]),
          effect: { name: "pay-action", executionId: ROOT, step: stepTextOf("pay", expectedVisit) },
        },
      ]);
    }
  });

  it("excludes other queued children and their nested namespaces, keeps self and prefix-colliding sibling, and drops succeeded places", async () => {
    const tuples = [
      tupleOf(
        "self",
        CHILD,
        [],
        [
          {
            key: "k1",
            action: "pay",
            executionId: CHILD,
            status: CompensationEntryStatus.Open,
            sequence: 1,
            compensated: { nodeId: "pay", visitNumber: 1 },
          },
        ],
      ),
      tupleOf("ns", OTHER),
      tupleOf("ns|sub", "grandchild"),
      tupleOf("ns2", "sibling"),
    ];
    const seenNs: string[] = [];
    const saver = saverOf(tuples, (cfg) => {
      const ns = (cfg.configurable as { checkpoint_ns?: string } | undefined)?.checkpoint_ns ?? "";
      seenNs.push(ns);
      return Promise.resolve(asFixture<CheckpointTuple>({ pendingWrites: [] }));
    });
    READING_GRAPH.getState.mockResolvedValue({
      values: { visits: {} },
      tasks: [{ id: "t-1", name: "pay", interrupts: [] }],
    });

    const res = await runEffectsOf(
      {
        deps: undoableDeps(),
        saver,
        tenantId: TENANT,
        thread: "t-1",
        executionId: CHILD,
        rootExecutionId: ROOT,
      },
      new Set([CHILD, OTHER]),
    );
    expect(seenNs).toEqual(["self", "ns2"]);
    // self's pay:1 is in succeeded, so only ns2's sibling pay:1 remains
    expect(res.underWay).toEqual([
      {
        place: placeOf("sibling", ["pay", 1]),
        effect: { name: "pay-action", executionId: "sibling", step: stepTextOf("pay", 1) },
      },
    ]);
  });

  it("childEffectsOf returns undefined on missing deps, pause, checkpointer, or decoding errors", async () => {
    const row = asFixture<QueuedChildExecution>({
      workflow: "wf",
      run: new Uint8Array(),
      tenantId: TENANT,
      executionId: CHILD,
      rootExecutionId: ROOT,
    });
    const parts = (deps: object | undefined) => ({
      registry: {
        depsOf: () =>
          asFixture<ReturnType<Parameters<typeof childEffectsOf>[0]["registry"]["depsOf"]>>(deps),
      },
      serde: asFixture<Parameters<typeof childEffectsOf>[0]["serde"]>({}),
    });

    DECODED.fn.mockClear();
    expect(await childEffectsOf(parts(undefined), row, new Set())).toBeUndefined();
    expect(await childEffectsOf(parts({ pause: undefined }), row, new Set())).toBeUndefined();
    expect(
      await childEffectsOf(parts({ pause: { checkpointer: undefined } }), row, new Set()),
    ).toBeUndefined();
    expect(DECODED.fn).not.toHaveBeenCalled();

    DECODED.fn.mockRejectedValueOnce(new Error("corrupt"));
    expect(
      await childEffectsOf(parts({ pause: { checkpointer: saverOf([]) } }), row, new Set()),
    ).toBeUndefined();
  });
});
