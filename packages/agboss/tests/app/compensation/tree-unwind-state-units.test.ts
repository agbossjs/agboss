/**
 * Direct unit tests for `tree-unwind-state.ts`: `checkpointOf` with/without saver and child
 * identity, `markTreeUndo` passing the tree and hiding sensitive values from outbound calls,
 * `markTreeUndo` without compensation store, `undoLedgerOf` without budgets, `treeSitesOf`
 * without a thread owner, and `cutOffRecordOf` default reason message.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../../src/app/app-deps.js";
import type { TreeState } from "../../../src/app/tree-move-types.js";
import {
  checkpointOf,
  cutOffRecordOf,
  markTreeUndo,
  treeSitesOf,
  undoLedgerOf,
} from "../../../src/app/compensation/tree-unwind-state.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { CompensationReason, CompensationStatus } from "../../../src/flow/compensation.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { UNWINDING_KEY } from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  entriesInCheckpoint: vi.fn(),
  treeStateOf: vi.fn(),
  recordNamesOf: vi.fn(),
  ownValuesHidden: vi.fn(),
}));

vi.mock("../../../src/flow/runtime/compensation/checkpoint-entries.js", () => ({
  entriesInCheckpoint: mocks.entriesInCheckpoint,
}));
vi.mock("../../../src/app/pause-frame.js", () => ({
  treeStateOf: mocks.treeStateOf,
}));
vi.mock("../../../src/pii/sensitive-names.js", () => ({
  recordNamesOf: mocks.recordNamesOf,
}));
vi.mock("../../../src/pii/known-records.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/pii/known-records.js")>()),
  ownValuesHidden: mocks.ownValuesHidden,
}));

const STATE: TreeState = {
  runId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  startedVersion: "1.0.0",
};
const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordNamesOf.mockReturnValue({ actions: new Map() });
  mocks.ownValuesHidden.mockReturnValue(() => (text: string) => text);
  mocks.treeStateOf.mockResolvedValue({
    contexts: { tenant: { tenantId: "acme" }, execution: {} },
  });
});

describe("tree-unwind-state helpers", () => {
  it("checkpointOf returns empty entries without a saver", async () => {
    const deps = { pause: undefined } as AppDeps;

    const stored = await checkpointOf(deps, STATE);

    expect(stored.entries).toStrictEqual([]);
    expect(stored.namespaces.size).toBe(0);
    expect(stored.children.size).toBe(0);
  });

  it("checkpointOf only inserts into children when child identity is defined", async () => {
    const entry = entryOf("e1");
    mocks.entriesInCheckpoint.mockResolvedValueOnce([
      { executionId: "child-no-id", namespace: "ns:1", child: undefined, entries: [entry] },
      {
        executionId: "child-with-id",
        namespace: "ns:2",
        child: { parentExecutionId: "root-1" },
        entries: [],
      },
    ]);
    const deps = { pause: { checkpointer: {} } } as AppDeps;

    const stored = await checkpointOf(deps, STATE);

    expect(stored.children.has("child-no-id")).toBe(false);
    expect(stored.children.get("child-with-id")).toStrictEqual({ parentExecutionId: "root-1" });
    expect(stored.namespaces.get("child-no-id")).toBe("ns:1");
    expect(stored.entries).toStrictEqual([entry]);
  });

  it("markTreeUndo reads the tree checkpoint with tenant/root ids and passes outbound calls to ownValuesHidden", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    mocks.recordNamesOf.mockReturnValue({ actions: new Map([["secret", {}]]) });
    mocks.treeStateOf.mockResolvedValueOnce({
      startInput: "in",
      contexts: { ctx: 1 },
      scope: { s: 2 },
      outdatedValues: ["old"],
      actionCalls: [{ token: "act-secret" }],
      a2aCalls: [{ token: "a2a-secret" }],
      toolCalls: [{ token: "tool-secret" }],
    });
    const deps = asFixture<AppDeps>({ compensation: { trees } });

    await markTreeUndo(deps, STATE, new Error("boom"));

    expect(mocks.treeStateOf).toHaveBeenCalledExactlyOnceWith(deps, TREE);
    expect(mocks.ownValuesHidden).toHaveBeenCalledExactlyOnceWith(deps, [
      "in",
      { ctx: 1 },
      { s: 2 },
      ["old"],
      [[{ token: "act-secret" }], [{ token: "a2a-secret" }], [{ token: "tool-secret" }]],
    ]);
    expect(await trees.findByIdInTree(TREE, UNWINDING_KEY)).toBeDefined();
  });

  it("markTreeUndo completes cleanly when deps.compensation is undefined", async () => {
    const deps = { compensation: undefined } as AppDeps;

    await expect(markTreeUndo(deps, STATE, new Error("boom"))).resolves.toBeUndefined();
  });

  it("undoLedgerOf returns usage unchanged when deps.budgets is undefined", async () => {
    const deps = { budgets: undefined } as AppDeps;
    const usage = [recordToolCost("act", 0.5)];
    const ledger = undoLedgerOf(deps, {});

    expect(ledger.tally(usage)).toBe(usage);
    await expect(ledger.record(usage)).resolves.toBeUndefined();
  });

  it("treeSitesOf leaves ownerId undefined when threadOwner returns undefined", async () => {
    const deps = {
      config: { name: "wf" },
      budgets: undefined,
      turns: { threadOwner: vi.fn(() => Promise.resolve(undefined)) },
    } as never;

    const { sites } = await treeSitesOf(deps, STATE, {
      signal: new AbortController().signal,
      lease: {} as never,
      reason: CompensationReason.ExecutionFailed,
      stored: { namespaces: new Map(), children: new Map() },
    });

    expect(sites.ownerId).toBeUndefined();
  });

  it("cutOffRecordOf uses the default stopped-while-held message when why is omitted", () => {
    const entry = entryOf("pay", { action: "pay-action" });
    const record = cutOffRecordOf(
      entry,
      CompensationReason.ExecutionFailed,
      "2026-01-01T00:00:00.000Z",
    );

    expect(record.status).toBe(CompensationStatus.Failed);
    expect(record.error?.code).toBe("execution.hold-undo-blocked");
    expect(record.error?.message).toBe(
      "pay-action is not undone: the execution was stopped while its undo was held",
    );
  });
});
