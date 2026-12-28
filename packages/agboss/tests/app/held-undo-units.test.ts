/** #1763 — what an undo that cannot go on does to its tree, one rule at a time. */
import { describe, expect, it, vi } from "vitest";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import {
  cutOffBy,
  heldStoppedResultOf,
  leftUndone,
} from "../../src/app/compensation/left-undone.js";
import { heldStopStatusOf } from "../../src/app/held-stop-check.js";
import {
  adviceOf,
  endedOrHeld,
  heldUndoOutputOf,
  isFrozenAtRest,
  isHeldForCalls,
  isLeftToItsHold,
  isUndoHeld,
  markUndoHeld,
  UNDO_HELD_KEY,
  undoHeld,
} from "../../src/app/held-undo.js";
import { keptForNext } from "../../src/app/kept-for-next.js";
import { damagedCall, UNSEALED_CALL_ADVICE } from "../../src/app/hold-reason.js";
import { TakeoverLimitError } from "../../src/app/takeover-limit.js";
import {
  CallOutcomeUnknownError,
  EffectOutcomeUnknownError,
  RequiredInputMissingError,
} from "../../src/flow/runtime/hold-errors.js";
import { CompensationEntryStatus, CompensationReason } from "../../src/flow/compensation.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { UndoScope, UndoState } from "../../src/infrastructure/execution-undo.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import {
  markValueOf,
  unwindingMarkOf,
  UNWINDING_KEY,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { asFixture } from "../helpers/as-fixture.js";
import {
  CANCEL_REQUEST_KEY,
  HELD_STOP_KEY,
  interruptCauseOf,
} from "../../src/app/interrupt-requests.js";

const heldOutputSpy = vi.fn((_deps: unknown, _state: unknown, hold: { reason: string }) => ({
  hold,
}));
const heldNowSpy = vi.fn(() => Promise.resolve({}));
vi.mock("../../src/app/framework-hold.js", () => ({
  heldNow: (...args: unknown[]) => heldNowSpy(...(args as [])),
  heldOutputOf: (...args: unknown[]) =>
    heldOutputSpy(...(args as [unknown, unknown, { reason: string }])),
}));

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const STATE = { tenantId: "acme", runId: "root-1", threadId: "t-1", startedVersion: "1" } as never;
const locked = damagedCall(new Error("cut"));
const blocked = new ExecutionError.HoldUndoBlocked({ message: "held", cause: locked });
const unreadable = new ExecutionError.HoldUndoBlocked({ message: "no checkpoint" });

function partsOf(marks: object, keys: Readonly<Record<string, unknown>> = {}) {
  const save = vi.fn(() => Promise.resolve(true));
  const parts = {
    leases: {
      pauseOf: () => Promise.resolve(marks),
      isCancelRequested: () => Promise.resolve(true),
      markedOf: () => Promise.resolve({ isCancelRequested: true }),
    },
    trees: {
      findByIdInTree: (_tree: unknown, key: string) => Promise.resolve(keys[key]),
      saveIfAbsentInTree: save,
    },
  } as never;
  return { parts, save };
}
const HOLD = { hold: { reason: "checkpoint-unreadable" } };
const PAUSE = { pause: { isExternallyPaused: true } };
const HELD_UNDO = { [UNDO_HELD_KEY]: { reason: "checkpoint-unreadable" } };
const CANCELLED = { [CANCEL_REQUEST_KEY]: { requestedAt: "", ownerId: null } };

describe("#1763: an undo that cannot go on", () => {
  it("is told from an undo refused before it began, and from any other error", () => {
    expect(isUndoHeld(blocked)).toBe(true);
    expect(isUndoHeld(unreadable)).toBe(false);
    expect(isUndoHeld(locked)).toBe(false);
  });

  it("an error that is no hold is thrown on, nothing written", async () => {
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    const { parts, save } = partsOf({});
    await expect(undoHeld(parts, STATE, {} as never, lost)).rejects.toBe(lost);
    expect(save).not.toHaveBeenCalled();
    await expect(heldUndoOutputOf(parts, STATE, lost)).rejects.toBe(lost);
    await expect(heldUndoOutputOf(parts, STATE, unreadable)).rejects.toBe(unreadable);
  });

  it("#1757: only a list stored under another order sends the operator to the earlier release", () => {
    const missing = { node: "undo-action", field: "notes", producers: [] };
    const stored = new RequiredInputMissingError({ ...missing, isStoredOtherwise: true });
    const absent = new RequiredInputMissingError(missing);

    expect(adviceOf(stored)).toMatch(/release that started it, under the same locale.*app\.stop/);
    expect(adviceOf(new Error("wrapped", { cause: stored }))).toBe(adviceOf(stored));
    expect(adviceOf(absent)).toMatch(/a lifted hold comes back.*app\.stop/);
    expect(adviceOf(absent)).not.toMatch(/earlier|release that started it/);
    expect(adviceOf(locked)).toMatch(/restore the PII secret or the row/);
  });

  it("a sweep takes it for done with for now, and rejects with anything else", async () => {
    await expect(endedOrHeld(Promise.resolve("ended"))).resolves.toBeUndefined();
    await expect(endedOrHeld(Promise.reject(blocked))).resolves.toBeUndefined();
    await expect(endedOrHeld(Promise.reject(unreadable))).rejects.toBe(unreadable);
  });

  it.each([
    ["not held", {}, { ...HELD_UNDO, ...CANCELLED }, false],
    ["held before its cancel", HOLD, CANCELLED, false],
    ["held by its undo", HOLD, { ...HELD_UNDO, ...CANCELLED }, true],
    [
      "stopped while held by its undo",
      HOLD,
      { ...HELD_UNDO, ...CANCELLED, [HELD_STOP_KEY]: { kind: "stop", mode: "after-step" } },
      false,
    ],
  ] as const)("a tree %s is left to its hold by a sweep: %#", async (_, marks, keys, isLeft) => {
    expect(await isLeftToItsHold(partsOf(marks, keys).parts, TREE, "t-1")).toBe(isLeft);
  });

  it("a stop asked while held that cannot be read is never taken for none: nothing says what to end the tree with", async () => {
    const { parts } = partsOf(HOLD, CANCELLED);
    const down = new Error("the store is down");
    const trees = {
      findByIdInTree: (_tree: unknown, key: string) =>
        key === HELD_STOP_KEY ? Promise.reject(down) : Promise.resolve(CANCELLED[key as never]),
    };
    const read = { ...(parts as object), trees } as never;
    await expect(interruptCauseOf(read, TREE, "t-1")).rejects.toBe(down);
  });

  it.each([
    ["nothing", {}, {}, false],
    ["a pause", PAUSE, {}, true],
    ["a hold", HOLD, HELD_UNDO, true],
    ["a pause made before its undo was held", PAUSE, HELD_UNDO, false],
  ] as const)("%s freezes a tree at rest: %#", async (_, marks, keys, isFrozen) => {
    expect(await isFrozenAtRest(partsOf(marks, keys).parts, TREE)).toBe(isFrozen);
  });

  it("markUndoHeld stores the reason under the reserved key", async () => {
    expect(UNDO_HELD_KEY).toBe("@agboss/undo-held");
    const { parts, save } = partsOf({});
    await markUndoHeld(parts, STATE, HoldReason.CheckpointUnreadable);
    expect(save).toHaveBeenCalledExactlyOnceWith(TREE, "@agboss/undo-held", {
      reason: HoldReason.CheckpointUnreadable,
    });
  });

  it("adviceOf handles unsealed call, EffectOutcomeUnknown, takeover reasons, and undefined reason", () => {
    const unsealed = new CheckpointUnsealError({
      reason: UnsealReason.Plain,
      cause: new StoreError.UnreadableRecord({ message: "plain" }),
    });
    expect(adviceOf(unsealed, HoldReason.EffectOutcomeUnknown)).toBe(UNSEALED_CALL_ADVICE);
    const unknown = new EffectOutcomeUnknownError([{ name: "charge", executionId: "root-1" }]);
    expect(adviceOf(unknown, HoldReason.EffectOutcomeUnknown)).toBe(
      `${unknown.message}, or stop it (app.stop), which undoes nothing more`,
    );
    expect(adviceOf(undefined, HoldReason.EffectOutcomeUnknown)).toBe(
      `${HoldReason.EffectOutcomeUnknown}, or stop it (app.stop), which undoes nothing more`,
    );
    const takeover = new TakeoverLimitError(
      HoldReason.TakeoverLimit,
      "root-1",
      { counted: 3, spared: 0, slow: 0 },
      { kind: "step", steps: ["pay"] },
    );
    expect(adviceOf(takeover, HoldReason.TakeoverLimit)).toBe(
      `${takeover.message}: find out why, then lift the hold, or stop it (app.stop), which undoes nothing more`,
    );
    expect(adviceOf(undefined, HoldReason.TakeoverCeiling)).toBe(
      `${HoldReason.TakeoverCeiling}: find out why, then lift the hold, or stop it (app.stop), which undoes nothing more`,
    );
    expect(adviceOf(locked, HoldReason.CheckpointUnreadable)).toMatch(
      /restore the PII secret or the row/,
    );
  });

  it("isHeldForCalls matches only HoldUndoBlocked wrapping call errors or EffectOutcomeUnknownError with areCalls", () => {
    const callErr = new CallOutcomeUnknownError([
      {
        name: "notify",
        executionId: "root-1",
        callId: "c-1",
        identity: "id-1",
        error: new Error("doubt"),
      },
    ]);
    const effCalls = new EffectOutcomeUnknownError([
      { name: "notify", executionId: "root-1", callId: "c-1" },
    ]);
    const effNotCalls = new EffectOutcomeUnknownError([{ name: "charge", executionId: "root-1" }]);
    const wrap = (cause: unknown) => new ExecutionError.HoldUndoBlocked({ message: "held", cause });

    expect(isHeldForCalls(callErr)).toBe(false);
    expect(isHeldForCalls(wrap(callErr))).toBe(true);
    expect(isHeldForCalls(wrap(effCalls))).toBe(true);
    expect(isHeldForCalls(wrap(effNotCalls))).toBe(false);
    expect(isHeldForCalls(wrap(locked))).toBe(false);
  });

  it("undoHeld keeps entries unless unread and heldUndoOutputOf reports the hold reason", async () => {
    const save = vi.fn(() => Promise.resolve(true));
    const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const registry = { entriesOf: vi.fn(() => []) };
    const history = { findById: () => Promise.resolve(undefined) };
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({}));
    const deps = asFixture({
      log,
      compensation: { registry },
      history,
      config: { version: "1" },
      build: { buildId: "b1" },
    });
    const parts = asFixture<Parameters<typeof undoHeld>[0]>({
      deps,
      leases: { raiseFrameworkHold, pauseOf: () => Promise.resolve({}) },
      trees: { saveIfAbsentInTree: save },
    });
    const unread = new TakeoverLimitError(
      HoldReason.TakeoverLimit,
      "root-1",
      { counted: 3, spared: 0, slow: 0 },
      { kind: "reading", steps: [] },
    );
    await expect(
      undoHeld(parts, STATE, asFixture<Parameters<typeof undoHeld>[2]>({}), unread),
    ).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    expect(registry.entriesOf).not.toHaveBeenCalled();

    const normal = damagedCall(new Error("cut"));
    await expect(
      undoHeld(parts, STATE, asFixture<Parameters<typeof undoHeld>[2]>({}), normal),
    ).rejects.toBeInstanceOf(ExecutionError.HoldUndoBlocked);
    expect(registry.entriesOf).toHaveBeenCalledTimes(1);

    const output = await heldUndoOutputOf(parts, STATE, blocked);
    expect(heldOutputSpy).toHaveBeenCalledWith(
      deps,
      STATE,
      { reason: HoldReason.CheckpointUnreadable },
      false,
    );
    expect(output).toMatchObject({ hold: { reason: HoldReason.CheckpointUnreadable } });
  });
});

describe("#1843: keptForNext", () => {
  it("passes through hand-over and hold errors unchanged", async () => {
    const lost = new ExecutionLeaseLostError({ rootExecutionId: "root-1" });
    await expect(
      keptForNext({ runId: "root-1", tenantId: "acme" }, "closing", () => Promise.reject(lost)),
    ).rejects.toBe(lost);
    await expect(
      keptForNext({ runId: "root-1", tenantId: "acme" }, "closing", () => Promise.reject(locked)),
    ).rejects.toBe(locked);
  });

  it("wraps any other error in ExecutionLeaseLostError with cause and logs warning when logger is present", async () => {
    const warn = vi.fn();
    const cause = new Error("store down");
    const err = await keptForNext(
      { runId: "root-1", tenantId: "acme", log: { warn } },
      "finishing",
      () => Promise.reject(cause),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ExecutionLeaseLostError);
    if (!(err instanceof ExecutionLeaseLostError))
      throw new Error("expected ExecutionLeaseLostError");
    const wrapped = err;
    expect(wrapped.cause).toBe(cause);
    expect(wrapped.rootExecutionId).toBe("root-1");
    expect(wrapped.message).toBe(
      "finishing of execution root-1 could not be finished: this instance stops, the next take of the lease continues it",
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "execution.end-handed-over",
      `${wrapped.message} (Error: store down)`,
      { executionId: "root-1", tenantId: "acme" },
    );

    await expect(
      keptForNext({ runId: "root-1", tenantId: "acme" }, "finishing", () => Promise.reject(cause)),
    ).rejects.toBeInstanceOf(ExecutionLeaseLostError);
  });
});

describe("#1852: heldStopStatusOf", () => {
  it("reads lease.undoMarksOf when present and reports stopped/clear/missing", async () => {
    const warn = vi.fn();
    const deps = asFixture<Parameters<typeof heldStopStatusOf>[0]>({ log: { warn } });
    const stoppedLease = asFixture<Parameters<typeof heldStopStatusOf>[2]>({
      undoMarksOf: () => Promise.resolve({ isHeldStop: true }),
    });
    const clearLease = asFixture<Parameters<typeof heldStopStatusOf>[2]>({
      undoMarksOf: () => Promise.resolve({ isHeldStop: false }),
    });
    const brokenLease = asFixture<Parameters<typeof heldStopStatusOf>[2]>({
      undoMarksOf: () => Promise.reject(new Error("boom")),
    });

    expect(await heldStopStatusOf(deps, TREE, stoppedLease)).toBe("stopped");
    expect(await heldStopStatusOf(deps, TREE, clearLease)).toBe("clear");
    expect(await heldStopStatusOf(deps, TREE, brokenLease)).toBe("missing");
    expect(await heldStopStatusOf(deps, TREE, undefined)).toBe("missing");
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("#1763: cutOffBy, heldStoppedResultOf, and leftUndone", () => {
  const depsWith = (
    keys: Readonly<Record<string, unknown>>,
    overrides: Record<string, unknown> = {},
  ) =>
    asFixture<Parameters<typeof cutOffBy>[0]>({
      log: { warn: vi.fn(), error: vi.fn() },
      compensation: {
        trees: {
          findByIdInTree: (_tree: unknown, key: string) => Promise.resolve(keys[key]),
        },
      },
      ...overrides,
    });

  it("cutOffBy distinguishes legacy mark, tree undo, part undo, missing marks, and non-held-stop", async () => {
    const cancelError = new ExecutionCancelledError({ message: "cancelled" });
    const cancelMark = markValueOf(unwindingMarkOf(cancelError));
    const legacy = depsWith({
      [UNWINDING_KEY]: cancelMark,
    });
    const noMarksLease = asFixture<Parameters<typeof cutOffBy>[2]>({
      undoMarksOf: () => Promise.resolve({ isHeldStop: false }),
    });
    expect(await cutOffBy(legacy, STATE, noMarksLease)).toStrictEqual({
      reason: CompensationReason.ExecutionCancelled,
    });

    const withUndoId = depsWith({
      [UNWINDING_KEY]: Object.assign({}, cancelMark, { undoId: "u-1" }),
      "@agboss/undo/u-1": {
        reason: CompensationReason.StepFailed,
        entries: ["k1"],
      },
    });
    expect(await cutOffBy(withUndoId, STATE, noMarksLease)).toBeUndefined();

    const treeAndPart = asFixture<Parameters<typeof cutOffBy>[2]>({
      undoMarksOf: () =>
        Promise.resolve({
          isHeldStop: true,
          undos: [
            { undoId: "u-1", scope: UndoScope.Part, state: UndoState.Begun },
            { undoId: "u-2", scope: UndoScope.Tree, state: UndoState.Begun },
          ],
        }),
    });
    expect(await cutOffBy(withUndoId, STATE, treeAndPart)).toStrictEqual({
      reason: CompensationReason.ExecutionCancelled,
    });

    const onlyPartAndFinished = asFixture<Parameters<typeof cutOffBy>[2]>({
      undoMarksOf: () =>
        Promise.resolve({
          isHeldStop: true,
          undos: [
            { undoId: "u-1", scope: UndoScope.Part, state: UndoState.Begun },
            { undoId: "u-2", scope: UndoScope.Tree, state: UndoState.Finished },
          ],
        }),
    });
    expect(await cutOffBy(withUndoId, STATE, onlyPartAndFinished)).toStrictEqual({
      reason: CompensationReason.StepFailed,
      entries: new Set(["k1"]),
    });

    const noUndos = asFixture<Parameters<typeof cutOffBy>[2]>({
      undoMarksOf: () => Promise.resolve({ isHeldStop: true }),
    });
    expect(await cutOffBy(withUndoId, STATE, noUndos)).toBeUndefined();

    const emptyMarkPart = depsWith({
      [UNWINDING_KEY]: { undoId: "u-1", cause: { name: "E" } },
      "@agboss/undo/u-1": {},
    });
    expect(await cutOffBy(emptyMarkPart, STATE, onlyPartAndFinished)).toStrictEqual({
      reason: CompensationReason.ExecutionFailed,
      entries: new Set(),
    });

    const missingMarkPart = depsWith({
      [UNWINDING_KEY]: { undoId: "u-1", cause: { name: "E" } },
    });
    expect(await cutOffBy(missingMarkPart, STATE, onlyPartAndFinished)).toStrictEqual({
      reason: CompensationReason.ExecutionFailed,
      entries: new Set(),
    });
  });

  it("heldStoppedResultOf falls back to reasonOfCause when nothing was cut off", async () => {
    const openEntry = {
      key: "k-open",
      action: "a-open",
      compensator: "c-open",
      sequence: 1,
      status: CompensationEntryStatus.Open,
    };
    const deps = depsWith(
      {
        [UNWINDING_KEY]: { undoId: "u-1", cause: { name: "E" } },
      },
      {
        compensation: {
          trees: { findByIdInTree: () => Promise.resolve(undefined) },
          registry: { entriesOf: () => [openEntry] },
        },
      },
    );
    const lease = asFixture<Parameters<typeof heldStoppedResultOf>[3]>({
      undoMarksOf: () => Promise.resolve({ isHeldStop: false }),
    });
    const cause = new ExecutionCancelledError({ message: "stop" });
    const result = await heldStoppedResultOf(deps, STATE, cause, lease);
    expect(result.error).toBe(cause);
    expect(result.compensations).toMatchObject([
      {
        compensator: { kind: "action", name: "c-open" },
        status: "failed",
        reason: CompensationReason.ExecutionCancelled,
      },
    ]);
  });

  it("leftUndone orders newest-first, filters by cut entries, skips all-foreign open entries, and warns on read failure", async () => {
    const closedRecord = {
      action: "a2",
      compensator: "c2",
      status: "completed",
      reason: CompensationReason.ExecutionFailed,
      compensatedAt: "2026-01-01T00:00:00.000Z",
    };
    const entries = [
      {
        key: "k1",
        action: "a1",
        compensator: "c1",
        sequence: 1,
        status: CompensationEntryStatus.Open,
      },
      {
        key: "k2",
        action: "a2",
        compensator: "c2",
        sequence: 2,
        status: CompensationEntryStatus.Closed,
        undo: [closedRecord],
      },
      {
        key: "k3",
        action: "a3",
        compensator: "c3",
        sequence: 3,
        status: CompensationEntryStatus.Open,
      },
      {
        key: "k4",
        action: "a4",
        compensator: "c4",
        sequence: 4,
        status: CompensationEntryStatus.Open,
        foreign: { own: [], others: [{ name: "charge", executionId: "other" }] },
      },
    ];
    const registry = { entriesOf: () => entries };
    const deps = asFixture<Parameters<typeof leftUndone>[0]>({
      log: { warn: vi.fn(), error: vi.fn() },
      compensation: { registry },
    });

    const all = await leftUndone(deps, STATE, { reason: CompensationReason.ExecutionFailed });
    expect(
      all.map((one) =>
        typeof one.compensator === "string" ? one.compensator : one.compensator.name,
      ),
    ).toEqual(["c3", "c2", "c1"]);
    expect(all.map((one) => one.status)).toEqual(["failed", "completed", "failed"]);

    const partial = await leftUndone(deps, STATE, {
      reason: CompensationReason.ExecutionFailed,
      entries: new Set(["k1"]),
    });
    expect(
      partial.map((one) =>
        typeof one.compensator === "string" ? one.compensator : one.compensator.name,
      ),
    ).toEqual(["c2", "c1"]);

    const warn = vi.fn();
    const broken = asFixture<Parameters<typeof leftUndone>[0]>({
      log: { warn, error: vi.fn() },
      compensation: {
        registry: {
          entriesOf: () => {
            throw Object.assign(new Error("boom"), { code: "store.down" });
          },
        },
      },
    });
    expect(await leftUndone(broken, STATE, { reason: CompensationReason.ExecutionFailed })).toEqual(
      [],
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "execution.record-incomplete",
      "execution root-1 is stopped, and what its undo left cannot be named: Error",
      { executionId: "root-1", tenantId: "acme" },
    );
  });
});
