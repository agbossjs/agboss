/** #1281 (10), #675, #1356 (WP6, unwind shard): what a handled failure's visit adds to its update. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  failedVisit,
  handledFailure,
  stoppedAtDispatch,
} from "../../../src/flow/runtime/visit-handled.js";
import { LimitError } from "../../../src/core/error-families/limit-errors.js";
import { usd } from "../../../src/units/index.js";
import { compensationsOfHeldVisit, compensationsOfVisit } from "../../../src/flow/compensation.js";
import { heldEntriesUndone } from "../../../src/flow/runtime/compensation/held-on-error.js";
import { passThroughHold } from "../../../src/flow/runtime/compensation/lost-step.js";
import { assertNotStopped } from "../../../src/flow/runtime/compensation/stopped-tree.js";
import { countsAsStep } from "../../../src/flow/runtime/limits.js";
import { caught } from "../../../src/flow/runtime/visit-failure.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { entryOf } from "./fixtures/compensation-entries.js";

vi.mock("../../../src/flow/compensation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/flow/compensation.js")>()),
  compensationsOfVisit: vi.fn(),
  compensationsOfHeldVisit: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/held-on-error.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../src/flow/runtime/compensation/held-on-error.js")
  >()),
  heldEntriesUndone: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/lost-step.js", () => ({
  passThroughHold: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/compensation/stopped-tree.js", () => ({
  assertNotStopped: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/limits.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/flow/runtime/limits.js")>()),
  countsAsStep: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/visit-failure.js", () => ({
  caught: vi.fn(),
}));

const u = (id: string) => ({ id }) as never;
const own = entryOf("own", { sequence: 3 });
const reported = entryOf("reported", { sequence: 2 });
const held = entryOf("held", { sequence: 1 });

const frame = {
  tag: "frame",
  execution: { tenant: { tenantId: "t" }, executionId: "e" },
};
const deps = {
  tag: "deps",
  limits: { budgets: { record: () => Promise.resolve() } },
};

const siteOf = (over: Record<string, unknown> = {}) =>
  ({
    state: { compensations: [] },
    deps,
    clock: { tag: "clock" },
    frame,
    isHeldBack: false,
    reported: { compensations: [reported] },
    failure: new Error("failed"),
    ...over,
  }) as never;

beforeEach(() => {
  vi.mocked(compensationsOfVisit).mockReset();
  vi.mocked(compensationsOfHeldVisit).mockReset();
  vi.mocked(heldEntriesUndone).mockReset();
  vi.mocked(passThroughHold).mockReset();
  vi.mocked(assertNotStopped).mockReset();
  vi.mocked(countsAsStep).mockReset();
  vi.mocked(caught).mockReset();
});

describe("handledFailure", () => {
  it("the failed child's undone entries first, the visit's own after, spend in the same order", async () => {
    vi.mocked(compensationsOfVisit).mockResolvedValue({
      compensations: [own],
      usage: [u("own")],
    } as never);
    vi.mocked(heldEntriesUndone).mockResolvedValue({ compensations: [held], usage: [u("held")] });
    const site = siteOf();

    const update = await handledFailure({ usage: [u("handled")], next: "side" }, site);

    expect(update).toStrictEqual({
      next: "side",
      usage: [u("handled"), u("held"), u("own")],
      compensations: [held, reported, own],
    });
    expect(compensationsOfVisit).toHaveBeenCalledExactlyOnceWith(site);
    expect(compensationsOfHeldVisit).not.toHaveBeenCalled();
    expect(heldEntriesUndone).toHaveBeenCalledExactlyOnceWith({
      state: { compensations: [] },
      frame,
      deps,
      clock: { tag: "clock" },
      isHeldBack: false,
      cause: (site as { failure: unknown }).failure,
    });
  });

  it("with nothing held and nothing of its own: the update's usage and no entries at all", async () => {
    vi.mocked(compensationsOfVisit).mockResolvedValue({});
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);

    const update = await handledFailure(
      { next: "side" },
      siteOf({ reported: { compensations: [] } }),
    );

    expect(update).toStrictEqual({ next: "side", usage: [] });
    expect("compensations" in update).toBe(false);
  });

  it("an update whose usage is no list has none of its own", async () => {
    vi.mocked(compensationsOfVisit).mockResolvedValue({ usage: [u("own")] } as never);
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);

    const update = await handledFailure({ usage: "x" } as never, siteOf());

    expect(update.usage).toStrictEqual([u("own")]);
  });

  it("a held-back undo action's owed undo is run, with the clock, the deps and the run, instead of the close", async () => {
    vi.mocked(compensationsOfHeldVisit).mockResolvedValue({ compensations: [own], usage: [] });
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);
    const contexts = { tag: "contexts" };
    const piiTokens = { "<email:1>": "a@b.c" };
    const state = { compensations: [], contexts, piiKey: "run-key", piiTokens };
    const site = siteOf({ isHeldBack: true, state });

    const update = await handledFailure({}, site);

    expect(compensationsOfVisit).not.toHaveBeenCalled();
    // #1713: the owed undo's model calls read with the run's contexts, key and tokens
    expect(compensationsOfHeldVisit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        clock: { tag: "clock" },
        deps,
        run: { contexts, piiKey: "run-key", piiTokens },
      }),
    );
    expect(update.compensations).toStrictEqual([reported, own]);
  });
});

describe("stoppedAtDispatch", () => {
  const closed = entryOf("taken", { status: "closed" as never });

  it("undoes what the children held with the step's own just-taken entries among them", async () => {
    vi.mocked(heldEntriesUndone).mockResolvedValue({ compensations: [closed], usage: [u("h")] });
    const taken = entryOf("taken", { sequence: 5 });
    const before = entryOf("before", { sequence: 4 });
    const site = { state: { compensations: [before] }, frame, deps, tag: "site" } as never;

    const update = await stoppedAtDispatch({ compensations: [taken], usage: [u("v")] }, site);

    expect(vi.mocked(heldEntriesUndone).mock.calls[0]?.[0]).toMatchObject({
      tag: "site",
      state: { compensations: [before, taken] },
    });
    expect(update).toStrictEqual({ usage: [u("v"), u("h")], compensations: [closed] });
  });

  it("an update that opened no entries leaves the state's as they are", async () => {
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);
    const before = entryOf("before");
    const site = { state: { compensations: [before] }, frame, deps } as never;

    const visited = { next: "x" } as never;
    const update = await stoppedAtDispatch(visited, site);

    expect(vi.mocked(heldEntriesUndone).mock.calls[0]?.[0]).toMatchObject({
      state: { compensations: [before] },
    });
    expect(update).toBe(visited);
  });

  it("checks assertNotStopped when a lease is present, records spent usage, and rethrows when stopped", async () => {
    const record = vi.fn(() => Promise.resolve());
    const stopErr = new Error("stopped");
    const leasedFrame = {
      execution: {
        tenant: { tenantId: "t" },
        executionId: "e",
        rootExecutionId: "r",
        lease: { scopeKey: "s" },
      },
    };
    const site = asFixture<Parameters<typeof stoppedAtDispatch>[1]>({
      state: { compensations: [] },
      frame: leasedFrame,
      deps: { limits: { budgets: { record } } },
    });

    vi.mocked(heldEntriesUndone).mockResolvedValueOnce(undefined);
    vi.mocked(assertNotStopped).mockResolvedValueOnce(undefined);
    const visited = asFixture<Parameters<typeof stoppedAtDispatch>[0]>({ next: "ok" });
    expect(await stoppedAtDispatch(visited, site)).toBe(visited);
    expect(assertNotStopped).toHaveBeenCalledExactlyOnceWith(
      { scopeKey: "s" },
      { tenantId: "t", rootExecutionId: "e" },
    );

    vi.mocked(heldEntriesUndone).mockResolvedValueOnce(undefined);
    vi.mocked(assertNotStopped).mockRejectedValueOnce(stopErr);
    await expect(stoppedAtDispatch(visited, site)).rejects.toBe(stopErr);
    expect(record).toHaveBeenCalledExactlyOnceWith([]);

    record.mockClear();
    vi.mocked(heldEntriesUndone).mockResolvedValueOnce({ compensations: [], usage: [u("s1")] });
    vi.mocked(assertNotStopped).mockRejectedValueOnce(stopErr);
    await expect(stoppedAtDispatch(visited, site)).rejects.toBe(stopErr);
    expect(record).toHaveBeenCalledExactlyOnceWith([u("s1")]);
  });
});

describe("failedVisit", () => {
  const makeVisit = (
    over: Partial<Parameters<typeof failedVisit>[0]["ran"]> = {},
    overRoot: Record<string, unknown> = {},
  ) =>
    asFixture<Parameters<typeof failedVisit>[0]>({
      node: { id: "n1" },
      state: { compensations: [], scope: { tag: "scope" } },
      frame,
      deps: { ...deps, compensation: { tag: "parts" } },
      clock: { now: () => 42 },
      ran: { isStep: false, isPastLimits: false, ...over },
      reported: { compensations: [] },
      signal: undefined,
      startedAt: 10,
      ...overRoot,
    });

  it("marks a limit error before limits passed as held back and passes exact context to caught and compensationsOfHeldVisit", async () => {
    const error = new LimitError.Steps({
      workflow: "wf",
      limit: 1,
      actual: 2,
      path: [],
      spentUsd: usd(0),
    });
    const signal = new AbortController().signal;
    const visit = makeVisit({ isStep: false, isPastLimits: false }, { signal });
    vi.mocked(caught).mockReturnValue({ next: "side" });
    vi.mocked(compensationsOfHeldVisit).mockResolvedValue({ compensations: [own], usage: [] });
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);

    const update = await failedVisit(visit, error);

    expect(passThroughHold).toHaveBeenCalledExactlyOnceWith(
      { node: visit.node, frame, parts: visit.deps.compensation, signal },
      error,
    );
    expect(caught).toHaveBeenCalledExactlyOnceWith(
      visit.deps,
      { frame, node: visit.node, state: visit.state, startedAt: 10, endedAt: 42 },
      error,
      { ranAsStep: false, reported: visit.reported },
      signal,
    );
    expect(compensationsOfHeldVisit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ scope: { tag: "scope" }, endedAt: 42 }),
    );
    expect(compensationsOfVisit).not.toHaveBeenCalled();
    expect(update).toStrictEqual({ next: "side", usage: [], compensations: [own] });
  });

  it("does not mark a limit error as held back after limits passed, nor a non-limit error before limits passed", async () => {
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfVisit).mockResolvedValue({});
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);

    await failedVisit(
      makeVisit({ isStep: true, isPastLimits: true }),
      new LimitError.Steps({ workflow: "wf", limit: 1, actual: 2, path: [], spentUsd: usd(0) }),
    );
    expect(caught).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { ranAsStep: true, reported: { compensations: [] } },
      undefined,
    );
    expect(compensationsOfVisit).toHaveBeenCalledTimes(1);

    await failedVisit(makeVisit({ isStep: false, isPastLimits: false }), new Error("plain"));
    expect(compensationsOfVisit).toHaveBeenCalledTimes(2);
    expect(compensationsOfHeldVisit).not.toHaveBeenCalled();
  });

  it("honors bound.isHeldBack and counts bound re-raises as a step only when not held back and countsAsStep is true", async () => {
    vi.mocked(caught).mockReturnValue({});
    vi.mocked(compensationsOfVisit).mockResolvedValue({});
    vi.mocked(compensationsOfHeldVisit).mockResolvedValue({ compensations: [], usage: [] });
    vi.mocked(heldEntriesUndone).mockResolvedValue(undefined);
    const boundErr = new Error("bound");

    // bound held back: overrides non-limit error to isHeldBack: true, does not count as step
    vi.mocked(countsAsStep).mockReturnValue(true);
    await failedVisit(
      makeVisit({
        isStep: false,
        isPastLimits: false,
        bound: { failure: boundErr, isHeldBack: true },
      }),
      new Error("plain"),
    );
    expect(caught).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { ranAsStep: false, reported: { compensations: [] } },
      undefined,
    );
    expect(compensationsOfHeldVisit).toHaveBeenCalledTimes(1);

    // bound not held back + countsAsStep true: counts as step, isHeldBack false
    await failedVisit(
      makeVisit({
        isStep: false,
        isPastLimits: false,
        bound: { failure: boundErr, isHeldBack: false },
      }),
      new LimitError.Steps({ workflow: "wf", limit: 1, actual: 2, path: [], spentUsd: usd(0) }),
    );
    expect(caught).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { ranAsStep: true, reported: { compensations: [] } },
      undefined,
    );
    expect(compensationsOfVisit).toHaveBeenCalledTimes(1);

    // bound not held back + countsAsStep false: does not count as step
    vi.mocked(countsAsStep).mockReturnValue(false);
    await failedVisit(
      makeVisit({
        isStep: false,
        isPastLimits: false,
        bound: { failure: boundErr, isHeldBack: false },
      }),
      new Error("plain"),
    );
    expect(caught).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { ranAsStep: false, reported: { compensations: [] } },
      undefined,
    );
  });
});
