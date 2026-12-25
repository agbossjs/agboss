/** #1850 — the last look before a tree finishes, when a stop or an operator's pause came while it waited for the children. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assertNothingLeft } from "../../src/app/compensation/finish-check.js";
import { CompensationEntryStatus } from "../../src/flow/compensation.js";

const found = vi.hoisted(() => ({
  checkpointOf: vi.fn(),
  settledChildrenOf: vi.fn(),
  assertNoneLost: vi.fn(),
  unwound: vi.fn(),
}));
vi.mock("../../src/app/compensation/root-unwind.js", () => ({
  canUnwind: () => true,
  checkpointOf: found.checkpointOf,
  marksOf: () => undefined,
}));
vi.mock("../../src/app/compensation/undone-in-full.js", () => ({
  recordAtOnce: () => Promise.resolve(),
  undoLedgerOf: () => ({
    record: () => Promise.resolve(),
    tally: (usage: unknown) => usage,
  }),
}));
vi.mock("../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: found.settledChildrenOf,
}));
vi.mock("../../src/app/pause-frame.js", () => ({ treeStateOf: () => Promise.resolve({}) }));
vi.mock("../../src/app/compensation/root-losses.js", () => ({
  assertNoneLost: found.assertNoneLost,
}));
vi.mock("../../src/flow/runtime/compensation/held-entries.js", () => ({
  canLeaveEntries: () => true,
}));
vi.mock("../../src/flow/runtime/compensation/unwinding-marks.js", () => ({
  markUndone: () => Promise.resolve(),
  withUndoneMarks: (_marks: unknown, entries: unknown) => Promise.resolve(entries),
}));
vi.mock("../../src/flow/runtime/compensation/unwind.js", () => ({
  mergedEntries: (stored: unknown) => stored,
  unwound: found.unwound,
}));

const OPEN = { key: "child-1:pay-action:1", status: CompensationEntryStatus.Open };
const DEPS = {
  graph: { nodes: new Map([["child", { id: "child", kind: "workflow" }]]) },
  config: { name: "shop-workflow" },
  turns: { threadOwner: () => Promise.resolve(undefined) },
} as never;
const STATE = { tenantId: "acme", threadId: "t-1", runId: "root-1" } as never;

const finish = (call: object): Promise<void> =>
  assertNothingLeft(DEPS, STATE, {
    ...{ kept: [], signal: new AbortController().signal, lease: {} },
    ...call,
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  found.settledChildrenOf.mockResolvedValue([]);
  found.checkpointOf.mockResolvedValue({ entries: [OPEN] });
});

describe("#1850: the last look before a finish", () => {
  it("a stop was accepted meanwhile: the stop ends the tree, and nothing is undone", async () => {
    const stop = new Error("stopped");
    await expect(finish({ interrupted: () => Promise.resolve(stop) })).rejects.toBe(stop);
    expect(found.unwound).not.toHaveBeenCalled();
  });

  it("an operator paused the tree meanwhile: it parks, and nothing is undone under a refused lease", async () => {
    await expect(finish({ isFenced: () => Promise.resolve(true) })).rejects.toMatchObject({
      name: "ExecutionPausedError",
    });
    expect(found.unwound).not.toHaveBeenCalled();
  });

  it("what is left is the root's own: it is kept, and what nobody knows is still asked for", async () => {
    await finish({ kept: [OPEN] });
    expect(found.unwound).not.toHaveBeenCalled();
    expect(found.assertNoneLost).toHaveBeenCalledOnce();
  });

  it("#1621: the undo of what is left is judged among the committed steps of that child too, and the root's own", async () => {
    const committed = { key: "child-1:charge-action:1", status: CompensationEntryStatus.Committed };
    const ofRoot = { key: "root-1:book-action:1", status: CompensationEntryStatus.Committed };
    found.checkpointOf.mockResolvedValue({ entries: [committed, OPEN, ofRoot] });
    found.unwound.mockResolvedValue({
      closed: [],
      usage: [],
      failures: [],
      finish: () => Promise.resolve(),
    });

    await finish({ kept: [ofRoot] });

    expect(found.unwound).toHaveBeenCalledWith(
      expect.objectContaining({ known: [OPEN], others: [committed, OPEN, ofRoot] }),
    );
  });
});
