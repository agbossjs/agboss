/**
 * unwind-launch shard — unit coverage for `bound-visit.ts`: `boundBeforeStep`, `boundAtDispatch`,
 * and `boundForLaunch`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  boundAtDispatch,
  boundBeforeStep,
  boundForLaunch,
} from "../../../src/flow/runtime/bound-visit.js";
import { boundFailureOf } from "../../../src/flow/runtime/compensation/bound-failure.js";
import { FailedAt } from "../../../src/flow/runtime/compensation/failed-at.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { closedOf, entryOf } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/runtime/compensation/bound-failure.js", () => ({
  boundFailureOf: vi.fn(),
}));

const parts = asFixture<NonNullable<Parameters<typeof boundBeforeStep>[0]["parts"]>>({
  trees: { tag: "trees" },
});
const whereOf = (
  compensations: readonly ReturnType<typeof entryOf>[],
  overParts?: Parameters<typeof boundBeforeStep>[0]["parts"],
) =>
  asFixture<Parameters<typeof boundBeforeStep>[0]>({
    node: { id: "n1" },
    frame: { tag: "frame" },
    parts: overParts,
    state: { compensations, scope: { tag: "scope" } },
  });

beforeEach(() => {
  vi.mocked(boundFailureOf).mockReset();
});

describe("boundBeforeStep and boundAtDispatch", () => {
  it("skips lookup when no entry is open, parts is absent, or parts.trees is absent", async () => {
    expect(await boundBeforeStep(whereOf([closedOf(entryOf("c1"))], parts))).toBeUndefined();
    expect(await boundBeforeStep(whereOf([entryOf("o1")], undefined))).toBeUndefined();
    expect(
      await boundBeforeStep(
        whereOf([entryOf("o1")], asFixture<Parameters<typeof boundBeforeStep>[0]["parts"]>({})),
      ),
    ).toBeUndefined();
    expect(await boundAtDispatch(whereOf([], parts))).toBeUndefined();
    expect(boundFailureOf).not.toHaveBeenCalled();
  });

  it("reads boundFailureOf when at least one entry is open alongside closed ones", async () => {
    const failure = new Error("bound");
    vi.mocked(boundFailureOf).mockResolvedValue({ failure, isHeldBack: true });
    const entries = [closedOf(entryOf("c1")), entryOf("o1")];

    expect(await boundBeforeStep(whereOf(entries, parts))).toStrictEqual({
      failure,
      isHeldBack: true,
    });
    expect(boundFailureOf).toHaveBeenCalledExactlyOnceWith(
      { node: { id: "n1" }, frame: { tag: "frame" }, parts, entries, scope: { tag: "scope" } },
      FailedAt.Step,
    );
  });

  it("combines state entries with newly opened entries for dispatch checks", async () => {
    const failure = new Error("dispatch-bound");
    vi.mocked(boundFailureOf).mockResolvedValue({ failure, isHeldBack: false });
    const opened = [entryOf("o1")];

    expect(await boundAtDispatch(whereOf([], parts), opened)).toBe(failure);
    expect(boundFailureOf).toHaveBeenCalledExactlyOnceWith(
      {
        node: { id: "n1" },
        frame: { tag: "frame" },
        parts,
        entries: opened,
        scope: { tag: "scope" },
      },
      FailedAt.Dispatch,
    );
  });
});

describe("boundForLaunch", () => {
  it("returns undefined without checking when hasLaunch is false, and delegates when true", async () => {
    const failure = new Error("launch-bound");
    vi.mocked(boundFailureOf).mockResolvedValue({ failure, isHeldBack: false });
    const opened = [entryOf("o1")];

    expect(await boundForLaunch(false, whereOf([], parts), opened)).toBeUndefined();
    expect(boundFailureOf).not.toHaveBeenCalled();

    expect(await boundForLaunch(true, whereOf([], parts), opened)).toBe(failure);
    expect(boundFailureOf).toHaveBeenCalledTimes(1);
  });
});
