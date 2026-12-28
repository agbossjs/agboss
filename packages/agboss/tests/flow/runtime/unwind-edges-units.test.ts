/**
 * Targeted unit tests for `unwind.ts` edge paths: late undo beginning/finishing for part vs
 * whole-tree seals, mixed late undo warning, `budgets.settled()` hand-over vs transient errors,
 * `isStopped` finish promise, `skipBodiesWait`, single `afterLoop` execution, and suppressing
 * `finishUndo` when any undo failed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import {
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import {
  undoOf as undoRequestOf,
  UndoKind,
} from "../../../src/flow/runtime/compensation/undo-names.js";
import { unwound, type UnwindSite } from "../../../src/flow/runtime/compensation/unwind.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { BeginUndoAnswer, UndoScope } from "../../../src/infrastructure/execution-undo.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE, undoOf } from "./fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({ undone: vi.fn() }));
vi.mock("../../../src/flow/runtime/compensation/undo.js", () => ({ undone: mocks.undone }));

const USAGE = recordToolCost("release-room-action", 0.25);
const UNDO = { undoId: "c".repeat(64), scope: UndoScope.Part };
const flushed = () => new Promise((resolve) => setImmediate(resolve));

function makeLease() {
  const beginUndo = vi.fn(() => Promise.resolve(BeginUndoAnswer.Begun));
  const finishUndo = vi.fn(() => Promise.resolve());
  const lease = {
    leaseExecutionId: TREE.rootExecutionId,
    enterStep: () => Promise.resolve(() => undefined),
    beginUndo,
    finishUndo,
  } as never;
  return { lease, beginUndo, finishUndo };
}

function makeSealing(overrides: Partial<UnwindSite> = {}) {
  const warn = vi.fn();
  const record = vi.fn(() => Promise.resolve());
  const onUndone = vi.fn(() => Promise.resolve());
  const registry = new CompensationRegistry();
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const { lease, beginUndo, finishUndo } = makeLease();
  const pending = () => new Promise<readonly never[]>(() => undefined);
  const closedWhere = vi.fn().mockResolvedValueOnce([]).mockImplementation(pending);
  const site: UnwindSite = {
    tree: TREE,
    beginning: {
      undo: UNDO,
      lease,
      cause: new Error("failed"),
      reason: CompensationReason.ExecutionFailed,
    },
    covers: () => true,
    runs: () => true,
    known: [],
    undoSiteOf: () => ({}) as never,
    parts: { timeout: seconds(15), registry, trees, log: { warn } as never },
    stepEntries: { closedWhere, visits: { closedWhere: pending } } as never,
    clock: new VirtualClock(),
    timeout: seconds(15),
    isSealing: true,
    record,
    tally: (usage) => usage,
    onUndone,
    ...overrides,
  };
  return { site, registry, trees, warn, record, onUndone, beginUndo, finishUndo, closedWhere };
}

beforeEach(() => {
  mocks.undone.mockReset();
  mocks.undone.mockImplementation((entry: CompensationEntry) =>
    Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [USAGE] }),
  );
});

describe("unwind.ts late undo edges", () => {
  it("part seal begins and finishes a late undo under UndoKind.Late and calls onUndone", async () => {
    const { site, registry, trees, beginUndo, finishUndo, onUndone, warn } = makeSealing({
      isWholeTree: false,
    });
    await unwound(site);

    const late = entryOf("late-part");
    registry.write(TREE, [late]);
    await flushed();

    const expected = undoRequestOf(UndoKind.Late, "late-part");
    expect(beginUndo).toHaveBeenCalledExactlyOnceWith(TREE, expected);
    expect(finishUndo).toHaveBeenCalledExactlyOnceWith(TREE, expected.undoId);
    expect(await trees.findByIdInTree(TREE, `@agboss/undo/${expected.undoId}`)).toMatchObject({
      entries: ["late-part"],
    });
    expect(onUndone).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it("part seal does not call onUndone or finishUndo when a late undo fails", async () => {
    const { site, registry, beginUndo, finishUndo, onUndone, warn } = makeSealing({
      isWholeTree: false,
    });
    await unwound(site);
    mocks.undone.mockImplementationOnce((entry: CompensationEntry) =>
      Promise.resolve({
        entry: closedOf(entry, CompensationStatus.Failed),
        record: { ...undoOf(entry, CompensationStatus.Failed), error: { message: "boom" } },
        usage: [],
      }),
    );

    registry.write(TREE, [entryOf("late-fail")]);
    await flushed();

    expect(beginUndo).toHaveBeenCalledOnce();
    expect(onUndone).not.toHaveBeenCalled();
    expect(finishUndo).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("part seal warns with the mixed effect name when a late undo leaves mixed effects", async () => {
    const { site, registry, onUndone, finishUndo, warn } = makeSealing({ isWholeTree: false });
    await unwound(site);
    mocks.undone.mockResolvedValueOnce({
      left: { own: ["own-late-effect"], others: [{ name: "shared", executionId: "e-2" }] },
    });

    registry.write(TREE, [entryOf("late-mixed", { action: "pay-action" })]);
    await flushed();

    expect(onUndone).not.toHaveBeenCalled();
    expect(finishUndo).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      "compensation.late-undo-failed",
      expect.stringContaining("own-late-effect"),
      expect.objectContaining({ executionId: "root-1", tenantId: "acme" }),
    );
  });

  it("whole-tree seal runs late undo under site.beginning without calling beginUndo, onUndone, or finishUndo", async () => {
    const { site, registry, beginUndo, finishUndo, onUndone, record } = makeSealing({
      isWholeTree: true,
    });
    await unwound(site);

    registry.write(TREE, [entryOf("late-whole")]);
    await flushed();

    expect(beginUndo).not.toHaveBeenCalled();
    expect(onUndone).not.toHaveBeenCalled();
    expect(finishUndo).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledExactlyOnceWith([USAGE]);
    expect(mocks.undone.mock.calls[0]?.[1]).toMatchObject({ undoId: UNDO.undoId });
  });
});

describe("unwind.ts budget settle, stop finish, skipBodiesWait, afterLoop, and failed finish", () => {
  it("rethrows a hand-over error from budgets.settled and swallows non-hand-over errors", async () => {
    const lost = new ExecutionLeaseLostError({ rootExecutionId: TREE.rootExecutionId });
    const handOverSite = makeSealing({
      isSealing: false,
      known: [entryOf("a")],
      budgets: { tally: (u) => u, settled: () => Promise.reject(lost) },
    });
    await expect(unwound(handOverSite.site)).rejects.toBe(lost);

    const transientSite = makeSealing({
      isSealing: false,
      known: [entryOf("b")],
      budgets: { tally: (u) => u, settled: () => Promise.reject(new Error("transient")) },
    });
    await expect(unwound(transientSite.site)).resolves.toMatchObject({
      closed: [expect.objectContaining({ key: "b" })],
    });
  });

  it("returns a Promise finish when isStopped is true", async () => {
    const { site } = makeSealing({ isStopped: true });
    const result = await unwound(site);
    const finishReturn = result.finish();

    expect(finishReturn).toBeInstanceOf(Promise);
    await finishReturn;
  });

  it("skips bodiesSettled when skipBodiesWait is true and runs it otherwise", async () => {
    const skipped = makeSealing({ isSealing: false, skipBodiesWait: true });
    await unwound(skipped.site);
    expect(skipped.closedWhere).not.toHaveBeenCalled();

    const awaited = makeSealing({ isSealing: false });
    await unwound(awaited.site);
    expect(awaited.closedWhere).toHaveBeenCalledOnce();
  });

  it("calls afterLoop at most once even when it returns new entries", async () => {
    const afterLoop = vi.fn(() => Promise.resolve([entryOf("late")]));
    const { site } = makeSealing({ isSealing: false, known: [], afterLoop });

    const result = await unwound(site);

    expect(afterLoop).toHaveBeenCalledTimes(1);
    expect(result.closed.map((entry) => entry.key)).toStrictEqual(["late"]);
  });

  it("does not call finishUndo when an undo failed", async () => {
    mocks.undone.mockImplementationOnce((entry: CompensationEntry) =>
      Promise.resolve({
        entry: closedOf(entry, CompensationStatus.Failed),
        record: undoOf(entry, CompensationStatus.Failed),
        usage: [],
      }),
    );
    const { site, finishUndo } = makeSealing({ isSealing: false, known: [entryOf("fail")] });

    const result = await unwound(site);
    await result.finish();

    expect(result.failures).toHaveLength(1);
    expect(finishUndo).not.toHaveBeenCalled();
  });
});
