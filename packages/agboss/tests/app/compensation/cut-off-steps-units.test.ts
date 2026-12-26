/**
 * #1843 (unwind-calls shard): unit tests for `cut-off-steps.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cutOffStepsOf } from "../../../src/app/compensation/cut-off-steps.js";
import type { TreeUndoSites } from "../../../src/app/compensation/tree-undo-sites.js";
import { idempotencyKeyOf } from "../../../src/flow/context/idempotency.js";

const mocks = vi.hoisted(() => ({
  entriesInCheckpoint: vi.fn(),
  readingGraphOf: vi.fn(),
  branchLaunchOf: vi.fn(),
  branchStateOf: vi.fn(),
  depsOfNamespace: vi.fn(),
}));

vi.mock("../../../src/flow/runtime/compensation/checkpoint-entries.js", () => ({
  entriesInCheckpoint: mocks.entriesInCheckpoint,
}));
vi.mock("../../../src/run/run-budgets.js", () => ({
  readingGraphOf: mocks.readingGraphOf,
}));
vi.mock("../../../src/flow/runtime/launch/branch-view.js", () => ({
  branchLaunchOf: mocks.branchLaunchOf,
  branchStateOf: mocks.branchStateOf,
}));
vi.mock("../../../src/app/compensation/tree-undo-sites.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/compensation/tree-undo-sites.js")>()),
  depsOfNamespace: mocks.depsOfNamespace,
}));

const STATE = { runId: "root-1", threadId: "t-1", tenantId: "acme", startedVersion: "1" };

function sitesOf(checkpointer?: { getTuple: ReturnType<typeof vi.fn> }) {
  const graph: Partial<TreeUndoSites["deps"]["graph"]> = {
    nodes: new Map(),
    launches: [],
  };
  const saver: Partial<NonNullable<TreeUndoSites["deps"]["pause"]>["checkpointer"]> = {
    getTuple: checkpointer?.getTuple,
  };
  const pause: Partial<NonNullable<TreeUndoSites["deps"]["pause"]>> = {
    checkpointer: saver as NonNullable<TreeUndoSites["deps"]["pause"]>["checkpointer"],
  };
  const deps: Partial<TreeUndoSites["deps"]> = {
    pause: checkpointer === undefined ? undefined : (pause as TreeUndoSites["deps"]["pause"]),
    graph: graph as TreeUndoSites["deps"]["graph"],
  };
  const sites: Partial<TreeUndoSites> = {
    deps: deps as TreeUndoSites["deps"],
    state: STATE,
  };
  return sites as TreeUndoSites;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("cutOffStepsOf (#1843)", () => {
  it("returns undefined without checkpointer or when execution is missing from checkpoint", async () => {
    expect(await cutOffStepsOf(sitesOf(undefined), "root-1")).toBeUndefined();

    const saver = { getTuple: vi.fn() };
    mocks.entriesInCheckpoint.mockResolvedValue([{ executionId: "other", namespace: "", at: {} }]);
    expect(await cutOffStepsOf(sitesOf(saver), "root-1")).toBeUndefined();
  });

  it("reads tasks, skips ended ones, extracts errorWrite names, and handles branch tickets", async () => {
    const payNode = { id: "pay", kind: "action" };
    const shipNode = { id: "ship", kind: "action" };
    const doneNode = { id: "done-node", kind: "action" };
    const resumeNode = { id: "resume-node", kind: "action" };
    const strNode = { id: "str-node", kind: "action" };
    const own = {
      graph: {
        nodes: new Map([
          ["pay", payNode],
          ["ship", shipNode],
          ["done-node", doneNode],
          ["resume-node", resumeNode],
          ["str-node", strNode],
        ]),
        launches: new Map(),
      },
    };
    mocks.depsOfNamespace.mockReturnValue(own);
    mocks.entriesInCheckpoint.mockResolvedValue([
      { executionId: "root-1", namespace: "", at: { configurable: { thread_id: "root-1" } } },
    ]);
    const saver = {
      getTuple: vi.fn().mockResolvedValue({
        pendingWrites: [
          ["t-done", "some-channel", 1],
          ["t-resume", "__resume__", "ok"],
          ["t-err-obj", "__error__", { name: "AbortError" }],
          ["t-err-nonstring", "__error__", { name: 42 }],
          ["t-err-null", "__error__", null],
          ["t-err-plain", "__error__", "text"],
          ["t-err-no-name", "__error__", {}],
        ],
      }),
    };
    const branchState = { branch: true };
    const ticket = {
      node: "ship",
      nodeId: "ship",
      visitNumber: 3,
      itemIndex: 1,
      copyNumber: 2,
      index: 0,
    };
    const strTicket = {
      node: "str-node",
      nodeId: "str-node",
      visitNumber: 5,
      itemIndex: 0,
      copyNumber: 1,
      index: 1,
    };
    mocks.branchLaunchOf.mockReturnValue({
      launch: { id: "launch-1" },
      ticket: { launchId: "launch-1" },
    });
    mocks.branchStateOf.mockReturnValue(branchState);
    const values = {
      visits: { pay: 2 },
      launch: { branches: [ticket, strTicket] },
    };
    mocks.readingGraphOf.mockReturnValue({
      getState: vi.fn().mockResolvedValue({
        values,
        tasks: [
          { id: "t-done", name: "done-node" },
          { id: "t-unknown", name: "missing-node" },
          { id: "t-resume", name: "resume-node" },
          { id: "t-err-obj", name: "pay" },
          { id: "t-err-nonstring", name: "pay" },
          { id: "t-err-null", name: "pay" },
          { id: "t-err-plain", name: "pay" },
          { id: "t-err-no-name", name: "pay" },
          { id: "t-branch", name: "ship", path: ["__pregel_push", 0] },
          { id: "t-str-path", name: "str-node", path: ["__pregel_push", "1"] },
        ],
      }),
    });

    const steps = await cutOffStepsOf(sitesOf(saver), "root-1");
    expect(steps).toBeDefined();
    const payKey = idempotencyKeyOf({ executionId: "root-1", nodeId: "pay", visitNumber: 3 });
    const doneKey = idempotencyKeyOf({
      executionId: "root-1",
      nodeId: "done-node",
      visitNumber: 1,
    });
    const resumeKey = idempotencyKeyOf({
      executionId: "root-1",
      nodeId: "resume-node",
      visitNumber: 1,
    });
    const strKey = idempotencyKeyOf({ executionId: "root-1", nodeId: "str-node", visitNumber: 1 });
    const shipKey = idempotencyKeyOf({
      executionId: "root-1",
      nodeId: "ship",
      visitNumber: 3,
      itemIndex: 1,
    });
    expect(steps?.has(doneKey)).toBe(false);
    expect(steps?.has(resumeKey)).toBe(true);
    expect("errorWrite" in (steps?.get(resumeKey) ?? {})).toBe(false);
    expect(steps?.get(strKey)).toEqual({
      node: strNode,
      nodeId: "str-node",
      visitNumber: 1,
      copyNumber: 1,
      state: values,
    });
    expect(steps?.get(shipKey)).toEqual({
      node: shipNode,
      nodeId: "ship",
      visitNumber: 3,
      itemIndex: 1,
      copyNumber: 2,
      state: branchState,
      branch: { launchId: "launch-1", branchIndex: 0 },
    });
    expect(mocks.branchStateOf).toHaveBeenCalledWith(values, { id: "launch-1" }, ticket, []);
    // Last pay task had errorWrite {} -> name ""
    expect(steps?.get(payKey)?.errorWrite).toEqual({ name: "" });
  });

  it("handles numeric task path when state.launch is absent", async () => {
    const payNode = { id: "pay", kind: "action" };
    mocks.depsOfNamespace.mockReturnValue({
      graph: { nodes: new Map([["pay", payNode]]), launches: new Map() },
    });
    mocks.entriesInCheckpoint.mockResolvedValue([{ executionId: "root-1", namespace: "", at: {} }]);
    const saver = { getTuple: vi.fn().mockResolvedValue(undefined) };
    mocks.readingGraphOf.mockReturnValue({
      getState: vi.fn().mockResolvedValue({
        values: { visits: {} },
        tasks: [{ id: "t-1", name: "pay", path: ["__pregel_push", 0] }],
      }),
    });

    const steps = await cutOffStepsOf(sitesOf(saver), "root-1");
    const payKey = idempotencyKeyOf({ executionId: "root-1", nodeId: "pay", visitNumber: 1 });
    expect(steps?.get(payKey)?.visitNumber).toBe(1);
    expect("branch" in (steps?.get(payKey) ?? {})).toBe(false);
  });

  it("keeps exact errorWrite.name and omits errorWrite when absent; handles undefined tuple", async () => {
    const payNode = { id: "pay", kind: "action" };
    mocks.depsOfNamespace.mockReturnValue({
      graph: { nodes: new Map([["pay", payNode]]), launches: new Map() },
    });
    mocks.entriesInCheckpoint.mockResolvedValue([{ executionId: "root-1", namespace: "", at: {} }]);
    const saver = {
      getTuple: vi
        .fn()
        .mockResolvedValueOnce({ pendingWrites: [["S", "__error__", { name: "AbortError" }]] })
        .mockResolvedValueOnce(undefined),
    };
    mocks.readingGraphOf.mockReturnValue({
      getState: vi.fn().mockResolvedValue({
        values: { visits: {} },
        tasks: [{ id: "S", name: "pay" }],
      }),
    });

    const withErr = await cutOffStepsOf(sitesOf(saver), "root-1");
    const payKey = idempotencyKeyOf({ executionId: "root-1", nodeId: "pay", visitNumber: 1 });
    expect(withErr?.get(payKey)?.errorWrite).toEqual({ name: "AbortError" });
    expect(withErr?.get(payKey)?.visitNumber).toBe(1);

    const noTuple = await cutOffStepsOf(sitesOf(saver), "root-1");
    expect(noTuple?.has(payKey)).toBe(true);
    expect(noTuple?.get(payKey)?.errorWrite).toBeUndefined();
    expect("errorWrite" in (noTuple?.get(payKey) ?? {})).toBe(false);
  });

  it("sets errorWrite.name to empty string for non-object, null, missing name, and non-string name", async () => {
    const payNode = { id: "pay", kind: "action" };
    mocks.depsOfNamespace.mockReturnValue({
      graph: { nodes: new Map([["pay", payNode]]), launches: new Map() },
    });
    mocks.entriesInCheckpoint.mockResolvedValue([{ executionId: "root-1", namespace: "", at: {} }]);
    mocks.readingGraphOf.mockReturnValue({
      getState: vi.fn().mockResolvedValue({
        values: { visits: {} },
        tasks: [{ id: "t-1", name: "pay" }],
      }),
    });
    const payKey = idempotencyKeyOf({ executionId: "root-1", nodeId: "pay", visitNumber: 1 });

    for (const bad of ["str", null, {}, { name: 123 }]) {
      const saver = {
        getTuple: vi.fn().mockResolvedValue({ pendingWrites: [["t-1", "__error__", bad]] }),
      };
      const steps = await cutOffStepsOf(sitesOf(saver), "root-1");
      expect(steps?.get(payKey)?.errorWrite).toEqual({ name: "" });
    }
  });
});
