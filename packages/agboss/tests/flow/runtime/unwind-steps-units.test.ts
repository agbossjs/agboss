/**
 * Unit tests for unwind-steps helpers: `begun-undo.ts`, `stopped-tree.ts`, `undo-names.ts`, and `undone-entry.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompensationReason } from "../../../src/flow/compensation.js";
import { begun, finished } from "../../../src/flow/runtime/compensation/begun-undo.js";
import { FailedAt } from "../../../src/flow/runtime/compensation/failed-at.js";
import {
  assertNotStopped,
  UndoStoppedError,
} from "../../../src/flow/runtime/compensation/stopped-tree.js";
import {
  markPart,
  partMarkOf,
  UndoKind,
  undoOf,
} from "../../../src/flow/runtime/compensation/undo-names.js";
import { leftToPerson, undoneOrLeft } from "../../../src/flow/runtime/compensation/undone-entry.js";
import { undone } from "../../../src/flow/runtime/compensation/undo.js";
import { assertNoneMixed } from "../../../src/flow/runtime/compensation/mixed-steps.js";
import { keptAsLeft, leftEntryOf } from "../../../src/flow/runtime/compensation/undo-left.js";
import { BeginUndoAnswer, UndoScope } from "../../../src/infrastructure/execution-undo.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf, TREE } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/runtime/compensation/undo.js", () => ({ undone: vi.fn() }));
vi.mock("../../../src/flow/runtime/compensation/mixed-steps.js", () => ({
  assertNoneMixed: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/undo-left.js", () => ({
  keptAsLeft: vi.fn(),
  leftEntryOf: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("begun-undo", () => {
  it("enters the lease step as an undo and always calls leave on success and failure", async () => {
    const leave = vi.fn();
    const enterStep = vi.fn(() => Promise.resolve(leave));
    const beginUndo = vi
      .fn<() => Promise<BeginUndoAnswer>>()
      .mockResolvedValueOnce(BeginUndoAnswer.Begun)
      .mockRejectedValueOnce(new Error("rpc failed"));
    const finishUndo = vi.fn(() => Promise.resolve());
    const lease = asFixture<NonNullable<Parameters<typeof begun>[0]["lease"]>>({
      leaseExecutionId: "root-1",
      enterStep,
      beginUndo,
      finishUndo,
    });
    const partUndo = undoOf(UndoKind.Step, "k1");
    const treeUndo = undoOf(UndoKind.Tree, "root-1");
    expect(partUndo.scope).toBe(UndoScope.Part);
    expect(treeUndo.scope).toBe(UndoScope.Tree);

    // Part scope with undefined parts does not crash
    await begun(
      { undo: partUndo, lease, cause: undefined, reason: CompensationReason.StepFailed },
      TREE,
      [entryOf("a")],
      undefined,
    );
    expect(enterStep).toHaveBeenCalledWith({ isUndo: true });
    expect(leave).toHaveBeenCalledTimes(1);

    // Tree scope does not write a part mark
    const saveIfAbsentInTree = vi.fn(() => Promise.resolve(true));
    await begun(
      { undo: treeUndo, lease, cause: undefined, reason: CompensationReason.ExecutionFailed },
      TREE,
      [entryOf("a")],
      asFixture<NonNullable<Parameters<typeof begun>[3]>>({ trees: { saveIfAbsentInTree } }),
    ).catch((e: unknown) => {
      expect(e).toBeInstanceOf(Error);
    });
    expect(saveIfAbsentInTree).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledTimes(2);

    await finished(
      { undo: partUndo, lease, cause: undefined, reason: CompensationReason.StepFailed },
      TREE,
    );
    expect(finishUndo).toHaveBeenCalledWith(TREE, partUndo.undoId);
    expect(leave).toHaveBeenCalledTimes(3);
  });
});

describe("stopped-tree", () => {
  it("ignores missing lease or marks, allows stop when cancel requested, and throws on stop or held-stop", async () => {
    await expect(assertNotStopped(undefined, TREE)).resolves.toBeUndefined();
    const noMethod = asFixture<NonNullable<Parameters<typeof assertNotStopped>[0]>>({});
    await expect(assertNotStopped(noMethod, TREE)).resolves.toBeUndefined();

    const leaseWith = (marks: unknown) =>
      asFixture<NonNullable<Parameters<typeof assertNotStopped>[0]>>({
        undoMarksOf: () => Promise.resolve(marks),
      });

    await expect(assertNotStopped(leaseWith(undefined), TREE)).resolves.toBeUndefined();
    await expect(
      assertNotStopped(leaseWith({ stop: undefined, isCancelRequested: false }), TREE),
    ).resolves.toBeUndefined();
    await expect(
      assertNotStopped(
        leaseWith({ stop: { kind: "stop" }, isCancelRequested: true, isHeldStop: false }),
        TREE,
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertNotStopped(
        leaseWith({ stop: { kind: "stop" }, isCancelRequested: false, isHeldStop: false }),
        TREE,
      ),
    ).rejects.toBeInstanceOf(UndoStoppedError);
    await expect(
      assertNotStopped(
        leaseWith({ stop: undefined, isCancelRequested: true, isHeldStop: true }),
        TREE,
      ),
    ).rejects.toBeInstanceOf(UndoStoppedError);
  });
});

describe("undo-names", () => {
  it("persists and reads back part marks including defaults, filtering, and null/absent stores", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const undo = undoOf(UndoKind.Step, "step-key");
    expect(await partMarkOf(undefined, TREE, undo.undoId)).toBeUndefined();
    await expect(
      markPart(undefined, TREE, undo.undoId, {
        cause: undefined,
        reason: CompensationReason.StepFailed,
        entries: [],
        leaseExecutionId: "root-1",
      }),
    ).resolves.toBeUndefined();

    await markPart(trees, TREE, undo.undoId, {
      cause: undefined,
      reason: CompensationReason.StepFailed,
      entries: [entryOf("e1")],
      leaseExecutionId: "child-1",
    });
    const rawDefault = await trees.findByIdInTree(TREE, `@agboss/undo/${undo.undoId}`);
    expect(rawDefault).toMatchObject({ excluded: [] });
    const readDefault = await partMarkOf(trees, TREE, undo.undoId);
    expect(readDefault).toStrictEqual({
      entries: ["e1"],
      leaseExecutionId: "child-1",
      failedAt: FailedAt.Step,
      reason: CompensationReason.StepFailed,
      isHeldBack: false,
      excluded: [],
      failure: undefined,
    });

    const second = undoOf(UndoKind.Join, "join-key");
    await markPart(trees, TREE, second.undoId, {
      cause: new Error("boom"),
      reason: CompensationReason.ExecutionFailed,
      failedAt: FailedAt.Dispatch,
      isHeldBack: true,
      excluded: [1, 3],
      entries: [entryOf("e2")],
      leaseExecutionId: "root-1",
    });
    const readFull = await partMarkOf(trees, TREE, second.undoId);
    expect(readFull?.failedAt).toBe(FailedAt.Dispatch);
    expect(readFull?.isHeldBack).toBe(true);
    expect(readFull?.excluded).toStrictEqual([1, 3]);
    expect(readFull?.failure?.message).toBe("boom");

    const malformed = asFixture<NonNullable<Parameters<typeof partMarkOf>[0]>>({
      findByIdInTree: () =>
        Promise.resolve({
          entries: ["ok", 42],
          excluded: [0, "bad", 1.5],
          leaseExecutionId: 99,
          failedAt: "unknown",
          reason: "unknown",
          isHeldBack: "yes",
        }),
    });
    expect(await partMarkOf(malformed, TREE, "m")).toStrictEqual({
      entries: ["ok"],
      leaseExecutionId: TREE.rootExecutionId,
      failedAt: FailedAt.Step,
      reason: CompensationReason.ExecutionFailed,
      isHeldBack: false,
      excluded: [0],
      failure: undefined,
    });

    const nonArray = asFixture<NonNullable<Parameters<typeof partMarkOf>[0]>>({
      findByIdInTree: () => Promise.resolve({ entries: "nope", excluded: null }),
    });
    expect((await partMarkOf(nonArray, TREE, "n"))?.entries).toStrictEqual([]);
    expect((await partMarkOf(nonArray, TREE, "n"))?.excluded).toStrictEqual([]);

    const nullVal = asFixture<NonNullable<Parameters<typeof partMarkOf>[0]>>({
      findByIdInTree: () => Promise.resolve(null),
    });
    expect(await partMarkOf(nullVal, TREE, "null")).toBeUndefined();
  });
});

describe("undone-entry", () => {
  const entry = entryOf("book", { executionId: "child-1" });
  const beginning = asFixture<Parameters<typeof undoneOrLeft>[2]>({
    undo: undoOf(UndoKind.Child, "child-1"),
    lease: undefined,
  });

  const siteWith = (overrides: Record<string, unknown> = {}) =>
    asFixture<Parameters<typeof undoneOrLeft>[0]>({
      tree: TREE,
      known: [entry],
      covers: () => true,
      undoSiteOf: () => ({}),
      ...overrides,
    });

  it("passes isLeft, isWholeRoot default, isEnding, and combined entries to undone and logs skips", async () => {
    const warn = vi.fn();
    const regEntry = entryOf("reg");
    const otherEntry = entryOf("other");
    const entriesOf = vi.fn(() => [regEntry]);
    vi.mocked(leftEntryOf).mockResolvedValueOnce(undefined);
    vi.mocked(undone).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof undone>>>({
        entry,
        record: { skipped: { others: [{ name: "charge", executionId: "other-1" }] } },
      }),
    );

    const site = siteWith({
      others: [otherEntry],
      goesOn: "root-1",
      parts: { registry: { entriesOf }, log: { warn } },
    });
    const result = await undoneOrLeft(site, entry, beginning);
    expect("record" in result).toBe(true);

    const call = asFixture<Parameters<typeof undone>[2]>(vi.mocked(undone).mock.calls[0]?.[2]);
    expect(call.isLeft).toBe(false);
    expect(call.isEnding).toBe(true);
    expect(await call.isWholeRoot()).toBe(false);
    expect(call.entries().map((one) => one.key)).toStrictEqual(["book", "other", "reg"]);
    const predicate = asFixture<[unknown, (e: unknown) => boolean]>(entriesOf.mock.calls[0] ?? []);
    expect(predicate[1](regEntry)).toBe(true);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "compensation.undo-skipped",
      expect.stringContaining(
        "its own effects: none known; not its own: charge, made by execution other-1",
      ),
      { executionId: "child-1", tenantId: "acme" },
    );

    vi.mocked(leftEntryOf).mockResolvedValueOnce(undefined);
    vi.mocked(undone).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof undone>>>({
        entry,
        record: { skipped: { others: [{ name: "charge", executionId: "other-1" }] } },
      }),
    );
    const resNoParts = await undoneOrLeft(siteWith({ parts: undefined }), entry, beginning);
    expect("record" in resNoParts).toBe(true);

    vi.mocked(leftEntryOf).mockResolvedValueOnce(undefined);
    vi.mocked(undone).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof undone>>>({
        entry,
        record: { skipped: { others: [{ name: "charge", executionId: "other-1" }] } },
      }),
    );
    const resNoLog = await undoneOrLeft(
      siteWith({ parts: { registry: { entriesOf }, log: undefined } }),
      entry,
      beginning,
    );
    expect("record" in resNoLog).toBe(true);
  });

  it("handles skipped === undefined, missing parts, known left entries, and default keptAsLeft payload", async () => {
    vi.mocked(leftEntryOf).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof leftEntryOf>>>({ entry }),
    );
    vi.mocked(undone).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof undone>>>({ entry, record: {} }),
    );
    const siteNoParts = siteWith({ goesOn: "child-1" });
    await undoneOrLeft(siteNoParts, entry, beginning);
    const call = asFixture<Parameters<typeof undone>[2]>(vi.mocked(undone).mock.calls[0]?.[2]);
    expect(call.isLeft).toBe(true);
    expect(call.isEnding).toBe(false);
    expect(call.entries().map((one) => one.key)).toStrictEqual(["book"]);

    vi.mocked(leftEntryOf).mockResolvedValueOnce(undefined);
    vi.mocked(undone).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof undone>>>({ left: undefined }),
    );
    vi.mocked(keptAsLeft).mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof keptAsLeft>>>({ entry }),
    );
    await undoneOrLeft(siteNoParts, entry, beginning);
    expect(keptAsLeft).toHaveBeenCalledExactlyOnceWith(siteNoParts, entry, {
      own: [entry.action],
      others: [],
    });
  });

  it("leftToPerson records usage before rethrowing assertNoneMixed errors", async () => {
    const record = vi.fn(() => Promise.resolve());
    const site = siteWith({ record });
    const usage = asFixture<Parameters<typeof leftToPerson>[2]>([]);
    vi.mocked(assertNoneMixed).mockRejectedValueOnce(new Error("mixed"));
    await expect(leftToPerson(site, [], usage)).rejects.toThrow("mixed");
    expect(record).toHaveBeenCalledExactlyOnceWith(usage);
  });
});
