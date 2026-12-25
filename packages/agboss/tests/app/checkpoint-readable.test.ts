/**
 * #1458: whether a root's checkpoint can be read (a value no key opens is not readable; any other failure is not this), and
 * what a kept record is made of when it cannot: no values and the flag.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ state: vi.fn(), spent: vi.fn() }));

vi.mock("../../src/app/execution-history.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/execution-history.js")>()),
  checkpointStateOf: mocks.state,
}));
vi.mock("../../src/app/lost-attempt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/lost-attempt.js")>()),
  spentStateOf: mocks.spent,
}));

import { isCheckpointUnreadable, keptValuesOf } from "../../src/app/checkpoint-readable.js";
import { EMPTY_STATE } from "../../src/app/execution-history.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/app/sealed-checkpointer.js";

const deps = { id: "deps" } as never;
const state = { runId: "run-1" } as never;
const unseal = () => new CheckpointUnsealError({ reason: UnsealReason.KeyLost });

beforeEach(() => {
  mocks.state.mockReset();
  mocks.spent.mockReset();
});

describe("#1458: isCheckpointUnreadable", () => {
  it("is false for a checkpoint that reads, true for one no key opens, also wrapped, false for any other failure", async () => {
    mocks.state.mockResolvedValueOnce({ path: [] });
    expect(await isCheckpointUnreadable(deps, state)).toBe(false);
    expect(mocks.state).toHaveBeenCalledWith(deps, state);

    mocks.state.mockRejectedValueOnce(unseal());
    expect(await isCheckpointUnreadable(deps, state)).toBe(true);

    mocks.state.mockRejectedValueOnce(new Error("graph", { cause: unseal() }));
    expect(await isCheckpointUnreadable(deps, state)).toBe(true);

    mocks.state.mockRejectedValueOnce(new Error("store down"));
    expect(await isCheckpointUnreadable(deps, state)).toBe(false);
  });
});

describe("#1458: keptValuesOf", () => {
  it("an unreadable checkpoint keeps no values and says so", async () => {
    mocks.state.mockRejectedValueOnce(unseal());

    const kept = await keptValuesOf(deps, state);

    expect(kept.values).toBe(EMPTY_STATE);
    expect(kept.flag).toEqual({ checkpointUnreadable: true });
    expect(mocks.state).toHaveBeenCalledTimes(1);
  });

  it("a readable checkpoint keeps its values and no flag", async () => {
    const values = { ...EMPTY_STATE, path: ["a"] };
    mocks.state.mockResolvedValue(values);
    mocks.spent.mockResolvedValue(values);

    const kept = await keptValuesOf(deps, state);

    expect(kept.values).toBe(values);
    expect(mocks.spent).toHaveBeenCalledWith(deps, state);
    expect(kept.flag).toEqual({});
    expect(Object.keys(kept.flag)).toEqual([]);
  });
});
