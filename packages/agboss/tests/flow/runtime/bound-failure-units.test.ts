/**
 * unwind-launch shard — unit coverage for `bound-failure.ts`: `boundFailureOf` and `boundLaunchOf`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CompensationReason } from "../../../src/flow/compensation.js";
import {
  boundFailureOf,
  boundLaunchOf,
  type BoundSite,
} from "../../../src/flow/runtime/compensation/bound-failure.js";
import { FailedAt } from "../../../src/flow/runtime/compensation/failed-at.js";
import { hasHeldEntries } from "../../../src/flow/runtime/compensation/held-entries.js";
import { owedEntryOf } from "../../../src/flow/runtime/compensation/held-undo.js";
import {
  partMarkOf,
  undoOf,
  UndoKind,
  type PartMark,
} from "../../../src/flow/runtime/compensation/undo-names.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/runtime/compensation/held-entries.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/held-entries.js")
  >()),
  hasHeldEntries: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/held-undo.js", () => ({
  owedEntryOf: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/undo-names.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/undo-names.js")
  >()),
  partMarkOf: vi.fn(),
}));

const frame = asFixture<Parameters<typeof boundFailureOf>[0]["frame"]>({
  execution: { tenant: { tenantId: "t1" }, executionId: "exec-1", rootExecutionId: "root-1" },
  step: { idempotencyKey: "step-key-1" },
});
const trees = asFixture<NonNullable<Parameters<typeof boundFailureOf>[0]["parts"]>["trees"]>({
  tag: "trees",
});
const parts = asFixture<NonNullable<Parameters<typeof boundFailureOf>[0]["parts"]>>({ trees });

const markOf = (over: Partial<PartMark> = {}): PartMark => ({
  entries: [],
  leaseExecutionId: "exec-1",
  failedAt: FailedAt.Step,
  reason: CompensationReason.ExecutionFailed,
  isHeldBack: false,
  excluded: [],
  failure: new Error("bound"),
  ...over,
});

beforeEach(() => {
  vi.mocked(hasHeldEntries).mockReset();
  vi.mocked(owedEntryOf).mockReset();
  vi.mocked(partMarkOf).mockReset();
});

describe("boundFailureOf", () => {
  it("handles undefined parts when checking held and owed entries", async () => {
    vi.mocked(hasHeldEntries).mockReturnValue(true);
    vi.mocked(owedEntryOf).mockReturnValue(entryOf("owed-1"));
    vi.mocked(partMarkOf).mockResolvedValue(undefined);

    const result = await boundFailureOf(
      asFixture<BoundSite>({ entries: [], scope: {}, frame, node: {}, parts: undefined }),
      FailedAt.Step,
    );

    expect(result).toBeUndefined();
    expect(partMarkOf).toHaveBeenCalledWith(
      undefined,
      { tenantId: "t1", rootExecutionId: "exec-1" },
      undoOf(UndoKind.Step, "step-key-1").undoId,
    );
    expect(partMarkOf).toHaveBeenCalledWith(
      undefined,
      { tenantId: "t1", rootExecutionId: "exec-1" },
      undoOf(UndoKind.SidePath, "owed-1").undoId,
    );
  });

  it("returns the matching step mark, ignoring marks from another FailedAt", async () => {
    const failure = new Error("step-boom");
    vi.mocked(hasHeldEntries).mockReturnValue(true);
    vi.mocked(owedEntryOf).mockReturnValue(undefined);
    vi.mocked(partMarkOf).mockResolvedValueOnce(
      markOf({ failure, failedAt: FailedAt.Dispatch, isHeldBack: true }),
    );

    expect(
      await boundFailureOf(
        asFixture<BoundSite>({ entries: [], scope: {}, frame, node: {}, parts }),
        FailedAt.Step,
      ),
    ).toBeUndefined();
    expect(owedEntryOf).toHaveBeenCalledTimes(1);

    vi.mocked(owedEntryOf).mockClear();
    vi.mocked(partMarkOf).mockResolvedValueOnce(
      markOf({ failure, failedAt: FailedAt.Step, isHeldBack: true }),
    );
    expect(
      await boundFailureOf(
        asFixture<BoundSite>({ entries: [], scope: {}, frame, node: {}, parts }),
        FailedAt.Step,
      ),
    ).toStrictEqual({ failure, isHeldBack: true });
    expect(owedEntryOf).not.toHaveBeenCalled();
  });

  it("checks owedEntryOf only for FailedAt.Step when no held step mark matched", async () => {
    const failure = new Error("side-boom");
    vi.mocked(hasHeldEntries).mockReturnValue(false);
    vi.mocked(owedEntryOf).mockReturnValue(entryOf("owed-1"));
    vi.mocked(partMarkOf).mockResolvedValue(markOf({ failure, failedAt: FailedAt.Step }));

    expect(
      await boundFailureOf(
        asFixture<BoundSite>({ entries: [], scope: {}, frame, node: {}, parts }),
        FailedAt.Dispatch,
      ),
    ).toBeUndefined();
    expect(partMarkOf).not.toHaveBeenCalled();
    expect(owedEntryOf).not.toHaveBeenCalled();

    expect(
      await boundFailureOf(
        asFixture<BoundSite>({ entries: [], scope: {}, frame, node: {}, parts }),
        FailedAt.Step,
      ),
    ).toStrictEqual({ failure, isHeldBack: false });
  });
});

describe("boundLaunchOf", () => {
  const tree = { tenantId: "t1", rootExecutionId: "exec-1" };

  it("returns empty excluded set when parts or quorum mark are absent", async () => {
    vi.mocked(partMarkOf).mockResolvedValue(undefined);

    const out = await boundLaunchOf({ launchId: "l1", frame, parts: undefined });
    expect(out).toStrictEqual({ excluded: new Set() });
    expect(partMarkOf).toHaveBeenCalledWith(
      undefined,
      tree,
      undoOf(UndoKind.Join, "exec-1", "l1").undoId,
    );
  });

  it("prefers the join failure over the step failure", async () => {
    const joinErr = new Error("join-err");
    const stepErr = new Error("step-err");
    vi.mocked(partMarkOf).mockImplementation(async (_trees, _tree, undoId) => {
      if (undoId === undoOf(UndoKind.Join, "exec-1", "l1").undoId) {
        return markOf({ failure: joinErr });
      }
      if (undoId === undoOf(UndoKind.Step, "step-key-1").undoId) {
        return markOf({ failure: stepErr });
      }
      return undefined;
    });

    expect(await boundLaunchOf({ launchId: "l1", frame, parts })).toStrictEqual({
      failure: joinErr,
      excluded: new Set(),
    });
  });

  it("falls back to the step failure when the join mark has none", async () => {
    const stepErr = new Error("step-err");
    vi.mocked(partMarkOf).mockImplementation(async (_trees, _tree, undoId) => {
      if (undoId === undoOf(UndoKind.Step, "step-key-1").undoId) {
        return markOf({ failure: stepErr });
      }
      return undefined;
    });

    expect(await boundLaunchOf({ launchId: "l1", frame, parts })).toStrictEqual({
      failure: stepErr,
      excluded: new Set(),
    });
  });

  it("returns excluded branch indexes from the quorum mark when no failure is bound", async () => {
    vi.mocked(partMarkOf).mockImplementation(async (_trees, _tree, undoId) => {
      if (undoId === undoOf(UndoKind.Quorum, "exec-1", "l1").undoId) {
        return markOf({ failure: undefined, excluded: [1, 3] });
      }
      return undefined;
    });

    expect(await boundLaunchOf({ launchId: "l1", frame, parts })).toStrictEqual({
      excluded: new Set([1, 3]),
    });
  });
});
