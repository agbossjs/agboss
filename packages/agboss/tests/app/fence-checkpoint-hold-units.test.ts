/**
 * #1843 / #1458 / #1763 (shard `fence-checkpoint`): direct unit tests for `calls-asked.ts`,
 * `framework-hold.ts`, `held-effects.ts`, `hold-of-calls.ts`, `hold-commands.ts`,
 * `hold-changes.ts`, `hold-reason.ts`, `on-lift.ts`, `planned-or-held.ts`, `hold-errors.ts`,
 * `unknown-calls.ts`, `unknown-effects-text.ts`, `step-hold.ts`, `frame-hold.ts`, and
 * `unseal-error.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  askLiftedOf,
  asksOf,
  keptAsk,
  markAskLifted,
  MAX_ASKS,
} from "../../src/app/calls-asked.js";
import { heldOutputOf, raisedHold, restingOutputOf } from "../../src/app/framework-hold.js";
import { areItsCallsSettled, heldEffectsOf } from "../../src/app/held-effects.js";
import { finishLatchedLift } from "../../src/app/hold-changes.js";
import { selectedPage, shownOf, type HoldSurface } from "../../src/app/hold-commands.js";
import { liftedOnceSettled } from "../../src/app/hold-of-calls.js";
import { damagedCall } from "../../src/app/hold-reason.js";
import { onLiftOf } from "../../src/app/on-lift.js";
import { plannedOrHeld } from "../../src/app/planned-or-held.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { Action } from "../../src/index.js";
import { currentFrame, runInFrame } from "../../src/flow/context/frame.js";
import {
  assertNoHold,
  heldEndOf,
  isRemembered,
  keptUnderWay,
  type CallsUnderWay,
  type StepHold,
} from "../../src/flow/context/frame-hold.js";
import { assertStepMayCall, forgetUnknownCalls } from "../../src/flow/context/step-hold.js";
import { unknownEffectsText } from "../../src/flow/runtime/compensation/unknown-effects-text.js";
import { keepUnknownEffects } from "../../src/flow/runtime/compensation/unknown-effects.js";
import {
  markUnwinding,
  UNWINDING_KEY,
  unwindingMarkOf,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";
import {
  CallOutcomeUnknownError,
  EffectOutcomeUnknownError,
  RequiredInputMissingError,
  SkippedUndoOutputNeededError,
} from "../../src/flow/runtime/hold-errors.js";
import {
  cutOffByCancelKey,
  keptUnknownCalls,
  keptUnknownCallsOf,
  listedUnknownCalls,
  routedUnknownOf,
  withCallsCutOff,
} from "../../src/flow/runtime/unknown-calls.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { keptHeldDetail } from "../../src/app/takeover-streak.js";

const TREE = { tenantId: "acme", rootExecutionId: "run-1" } as const;

@Action({ name: "fc-undo", description: "Undoes", effect: "idempotent" })
class FcUndo {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({
  name: "fc-pay",
  description: "Pays",
  effect: "idempotent",
  compensateWith: FcUndo,
})
class FcPay {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

@Action({ name: "fc-plain", description: "Plain", effect: "idempotent" })
class FcPlain {
  execute(): Promise<void> {
    return Promise.resolve();
  }
}

function makeStores() {
  const clock = new VirtualClock();
  const db = new InMemoryDatabase();
  const trees = new InMemoryExecutionTreeRepository(db);
  const leases = new InMemoryExecutionLeaseRepository(
    storeClockOf(clock),
    applicationOn(":memory:"),
    db,
  );
  const pauses = new InMemoryPausedExecutionRepository();
  return { clock, db, trees, leases, pauses };
}

function makeSurface(
  stores: ReturnType<typeof makeStores>,
  over: Partial<HoldSurface> = {},
): HoldSurface {
  return {
    leases: stores.leases,
    trees: stores.trees,
    pauses: stores.pauses,
    clock: stores.clock,
    records: {
      findByTenantIdAndRunId: () => Promise.resolve({ threadId: "t-1" } as never),
      lastTurns: () => Promise.resolve([]),
    },
    ...over,
  };
}

describe("calls-asked (#1843)", () => {
  it("tracks asks from 0 up to MAX_ASKS, handles non-finite and null fields, and round-trips askLiftedOf", async () => {
    const { trees } = makeStores();
    const at = { trees, tree: TREE };
    expect(await asksOf(at, "call-1")).toEqual({ times: 0, last: undefined });

    for (let i = 0; i < MAX_ASKS; i += 1) {
      const saved = await keptAsk(at, "call-1", i, {
        askedAt: 100 + i,
        liftedEpoch: 10 + i,
        since: { heldAt: 200 + i, holdEpoch: 1 + i },
      });
      expect(saved).toBe(true);
      const read = await asksOf(at, "call-1");
      expect(read).toEqual({
        times: i + 1,
        last: {
          askedAt: 100 + i,
          liftedEpoch: 10 + i,
          since: { heldAt: 200 + i, holdEpoch: 1 + i },
        },
      });
    }
    expect(
      await keptAsk(at, "call-1", 0, {
        askedAt: 999,
        liftedEpoch: 999,
        since: { heldAt: 999, holdEpoch: 999 },
      }),
    ).toBe(false);

    await trees.saveIfAbsentInTree(TREE, "@agboss/call-asked/bad", null);
    await keptAsk(at, "call-null", 0, {
      askedAt: Number.NaN,
      liftedEpoch: Number.POSITIVE_INFINITY,
      since: { heldAt: 0, holdEpoch: 0 },
    });
    expect(await asksOf(at, "call-null")).toEqual({
      times: 1,
      last: { askedAt: 0, liftedEpoch: 0, since: { heldAt: 0, holdEpoch: 0 } },
    });

    expect(await askLiftedOf(at, 7)).toBeUndefined();
    expect(await markAskLifted(at, 7, { heldAt: 50, holdEpoch: 3 })).toBe(true);
    expect(await askLiftedOf(at, 7)).toEqual({ heldAt: 50, holdEpoch: 3 });

    const partialTrees = {
      findByIdInTree: vi
        .fn()
        .mockResolvedValueOnce({ heldAt: 50 })
        .mockResolvedValueOnce({ holdEpoch: 3 })
        .mockResolvedValueOnce({ heldAt: "50", holdEpoch: 3 })
        .mockResolvedValueOnce(null),
      saveIfAbsentInTree: vi.fn(),
    } as never;
    expect(await askLiftedOf({ trees: partialTrees, tree: TREE }, 1)).toBeUndefined();
    expect(await askLiftedOf({ trees: partialTrees, tree: TREE }, 2)).toBeUndefined();
    expect(await askLiftedOf({ trees: partialTrees, tree: TREE }, 3)).toBeUndefined();
    expect(await askLiftedOf({ trees: partialTrees, tree: TREE }, 4)).toBeUndefined();
  });
});

describe("held-effects, hold-of-calls, hold-commands, hold-changes, on-lift (#1843)", () => {
  it("reports timesAsked only for askable calls with asks > 0, and checks areItsCallsSettled strictly", async () => {
    const stores = makeStores();
    const { trees, leases } = stores;
    const at = makeSurface(stores, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Pending } as never),
      },
    });
    await keepUnknownEffects({ trees, tree: TREE }, "run-1", [
      { name: "pay-ask", callId: "c-ask", executionId: "run-1", isAskable: true },
      { name: "pay-noask", callId: "c-noask", executionId: "run-1" },
      { name: "by-hand", callId: "c-hand", executionId: "run-1", needsUndoByHand: true },
    ]);
    await keptAsk({ trees, tree: TREE }, "c-ask", 0, {
      askedAt: 1,
      liftedEpoch: 1,
      since: { heldAt: 1, holdEpoch: 1 },
    });
    await keptAsk({ trees, tree: TREE }, "c-noask", 0, {
      askedAt: 1,
      liftedEpoch: 1,
      since: { heldAt: 1, holdEpoch: 1 },
    });
    const hold = await leases.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });
    const effects = await heldEffectsOf(at, { ...TREE, hold });
    expect(effects).toHaveLength(3);
    expect(effects.find((e) => e.callId === "c-ask")?.timesAsked).toBe(1);
    expect(effects.find((e) => e.callId === "c-noask")?.timesAsked).toBeUndefined();
    expect(effects.find((e) => e.callId === "c-hand")?.needsUndoByHand).toBe(true);

    const noCalls = makeSurface(stores, { calls: undefined });
    expect((await heldEffectsOf(noCalls, { ...TREE, hold })).length).toBe(3);

    const otherHold = { ...hold, reason: HoldReason.NoCompatibleBuild };
    expect(await heldEffectsOf(at, { ...TREE, hold: otherHold })).toEqual([]);
    expect(await areItsCallsSettled(at, { ...TREE, hold: otherHold })).toBe(false);

    const stores2 = makeStores();
    const hold2 = await stores2.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await keepUnknownEffects({ trees: stores2.trees, tree: TREE }, "run-1", [
      { name: "c1", callId: "k1", executionId: "run-1" },
      { name: "act1", executionId: "run-1" },
    ]);
    const settledCalls = makeSurface(stores2, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
      },
    });
    expect(await areItsCallsSettled(settledCalls, { ...TREE, hold: hold2 })).toBe(false);
  });

  it("liftedOnceSettled checks hold presence, books prices only when all deps present, and handles beforeClear", async () => {
    const stores = makeStores();
    expect(await liftedOnceSettled(makeSurface(stores), TREE, {})).toBe(false);

    await keepUnknownEffects({ trees: stores.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "k1", executionId: "run-1" },
    ]);
    await stores.leases.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });

    const findAll = vi.fn().mockResolvedValue([]);
    const saveAll = vi.fn().mockResolvedValue(undefined);
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
    const partialNoLog = makeSurface(stores, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
        findAllByTenantIdAndRootExecutionId: findAll,
      },
      costLedger: { saveAll },
      log: undefined,
    });
    expect(await liftedOnceSettled(partialNoLog, TREE, {})).toBe(true);
    expect(findAll).not.toHaveBeenCalled();

    const stores2 = makeStores();
    await keepUnknownEffects({ trees: stores2.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "k1", executionId: "run-1" },
    ]);
    await stores2.leases.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });
    const full = makeSurface(stores2, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
        findAllByTenantIdAndRootExecutionId: findAll,
      },
      costLedger: { saveAll },
      log,
    });
    expect(await liftedOnceSettled(full, TREE, {})).toBe(true);
    expect(findAll).toHaveBeenCalledExactlyOnceWith("acme", "run-1");

    const stores3 = makeStores();
    const hold3 = await stores3.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    const latched = await stores3.leases.latchHoldLift(TREE, hold3.holdEpoch);
    if (latched === undefined || latched.liftAt === null) throw new Error("expected latched");
    expect(
      await finishLatchedLift(
        makeSurface(stores3),
        { ...TREE, hold: hold3 },
        { ...latched, liftAt: latched.liftAt },
        {},
        () => Promise.resolve(false),
      ),
    ).toBe(false);
    expect((await stores3.leases.pauseOf(TREE)).hold).toBeDefined();
  });

  it("shownOf includes detail, recordedReason, and onLift; selectedPage returns [] for missing executionId; onLiftOf checks unwinding", async () => {
    const stores = makeStores();
    await keptHeldDetail(stores.trees, TREE, "step died twice");
    const hold = await stores.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.TakeoverLimit,
    });
    const shown = await shownOf(makeSurface(stores), {
      ...TREE,
      hold: { ...hold, recordedReason: "boom" },
    });
    expect(shown.detail).toBe("step died twice");
    expect(shown.recordedReason).toBe("boom");
    expect(shown.onLift).toBeUndefined();

    const stores2 = makeStores();
    const hold2 = await stores2.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await markUnwinding(
      { trees: stores2.trees, tree: TREE, key: UNWINDING_KEY },
      unwindingMarkOf(new Error("cancel")),
    );
    expect(await onLiftOf(makeSurface(stores2), TREE)).toBe("ends");
    const shown2 = await shownOf(makeSurface(stores2), { ...TREE, hold: hold2 });
    expect(shown2.onLift).toBe("ends");

    const stores3 = makeStores();
    await stores3.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, {});
    expect(await onLiftOf(makeSurface(stores3), TREE)).toBe("ends");

    expect(
      await selectedPage(makeSurface(stores), { tenantId: "acme", executionId: "missing" }, 10),
    ).toEqual({
      trees: [],
    });
  });
});

describe("framework-hold, hold-reason, planned-or-held, unseal-error, hold-errors (#1458, #1763, #1843)", () => {
  it("logs repeated-takeovers text, unknown effects text, and handles heldOutputOf isUnread", async () => {
    const stores = makeStores();
    const warn = vi.fn();
    const baseDeps = {
      log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      build: { buildId: "b1" },
      compensation: { trees: stores.trees },
      tracing: undefined,
      config: { name: "wf" },
    };
    const state = { runId: "run-1", tenantId: "acme", threadId: "t-1", startedVersion: "1" };

    await raisedHold(
      { deps: baseDeps as never, leases: stores.leases as never },
      state,
      HoldReason.TakeoverLimit,
    );
    expect(warn.mock.calls[0]?.[1]).toContain("its process died again and again");

    const stores2 = makeStores();
    await keepUnknownEffects({ trees: stores2.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "c1", executionId: "run-1" },
    ]);
    await raisedHold(
      {
        deps: { ...baseDeps, compensation: { trees: stores2.trees } } as never,
        leases: stores2.leases as never,
      },
      state,
      HoldReason.EffectOutcomeUnknown,
    );
    expect(warn.mock.calls[1]?.[1]).toContain("may have been carried out");
    expect(warn.mock.calls[1]?.[1]).toContain("After that the execution goes on");

    const noTreesDeps = { ...baseDeps, compensation: undefined };
    const stores3 = makeStores();
    await raisedHold(
      { deps: noTreesDeps as never, leases: stores3.leases as never },
      state,
      HoldReason.EffectOutcomeUnknown,
    );
    expect(warn.mock.calls[2]?.[1]).toContain("After that the execution goes on");

    const out = await heldOutputOf(
      baseDeps as never,
      state,
      { reason: HoldReason.TakeoverLimit },
      true,
    );
    expect(out.isHeld).toBe(true);
    expect(out.path).toEqual([]);
    const restOut = await restingOutputOf(baseDeps as never, state, true);
    expect(restOut.path).toEqual([]);
  });

  it("covers damagedCall, CheckpointUnsealError KeyLost message, plannedOrHeld non-hold error, and hold-errors fields", async () => {
    const cause = new Error("bad json");
    const err = damagedCall(cause);
    expect(err).toBeInstanceOf(CheckpointUnsealError);
    expect(err.reason).toBe(UnsealReason.Malformed);
    expect(err.message).toContain("an outbound call");
    expect(err.cause).toBe(cause);

    const lost = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });
    expect(lost.message).toContain("the application's PII secret does not open it");

    const release = vi.fn().mockResolvedValue(undefined);
    const other = new Error("not a hold");
    await expect(
      plannedOrHeld(
        { deps: {} as never, leases: {} as never },
        { runId: "run-1", tenantId: "acme", threadId: "t-1", startedVersion: "1" },
        { release } as never,
        () => Promise.reject(other),
      ),
    ).rejects.toBe(other);
    expect(release).toHaveBeenCalledOnce();

    const missingDefault = new RequiredInputMissingError({ node: "n", field: "f", producers: [] });
    expect(missingDefault.isStoredOtherwise).toBe(false);
    const missingOther = new RequiredInputMissingError({
      node: "n",
      field: "f",
      producers: [],
      isStoredOtherwise: true,
    });
    expect(missingOther.isStoredOtherwise).toBe(true);

    const skipped = new SkippedUndoOutputNeededError({ undo: "u1", needing: ["a", "b"] });
    expect(SkippedUndoOutputNeededError.code).toBe("execution.hold.skipped-undo-output-needed");
    expect(skipped.message).toContain("a, b");
    expect(skipped.message).toContain("u1");

    const mixedErr = new EffectOutcomeUnknownError([
      { name: "act1", executionId: "e1" },
      { name: "call1", callId: "k1", executionId: "e1" },
    ]);
    expect(EffectOutcomeUnknownError.code).toBe("execution.hold.effect-outcome-unknown");
    expect(mixedErr.actions).toEqual(["act1", "call1"]);
    expect(mixedErr.areCalls).toBe(false);

    const callCause = new Error("timeout");
    const callErr = new CallOutcomeUnknownError([
      { name: "pay", callId: "k1", identity: "id1", executionId: "e1", error: callCause },
    ]);
    expect(CallOutcomeUnknownError.code).toBe("execution.hold.call-outcome-unknown");
    expect(callErr.cause).toBe(callCause);
    const emptyCallErr = new CallOutcomeUnknownError([]);
    expect(emptyCallErr.cause).toBeUndefined();
  });
});

describe("unknown-effects-text, unknown-calls, step-hold, and frame-hold (#1843)", () => {
  it("formats every effect kind and onLift suffix with '. ' separator", () => {
    const text = unknownEffectsText(
      [
        { name: "c1", callId: "k1", executionId: "e1" },
        { name: "p1", callId: "k2", executionId: "e1", needsUndoByHand: true },
        { name: "m1", executionId: "e1", mixed: { own: ["step-a"], others: [] } },
        { name: "a1", executionId: "e1" },
      ],
      "ends",
    );
    expect(text).toContain("may have been carried out, and nobody knows");
    expect(text).toContain("made a call that was carried out, and what undoes it cannot be told");
    expect(text).toContain("took effect and is not undone");
    expect(text).toContain("may have taken effect, and nothing undoes it");
    expect(text).toContain(". After that the execution, which was asked to end, ends");
    expect(text).toContain(". ");
    expect(unknownEffectsText([{ name: "a1", executionId: "e1" }])).not.toContain("After that");
  });

  it("handles routedUnknownOf, keptUnknownCalls, listedUnknownCalls, and withCallsCutOff", async () => {
    const callError = new Error("socket");
    const err = new CallOutcomeUnknownError([
      { name: "pay", callId: "k1", identity: "id-1", executionId: "e1", error: callError },
    ]);
    expect(routedUnknownOf({ errors: [] }, new Error("other"))).toBeUndefined();
    expect(routedUnknownOf({ errors: [] }, err)).toBeUndefined();
    expect(
      routedUnknownOf(
        { errors: [{ error: OutboundCallError.Unreconciled, target: "t" } as never] },
        err,
      ),
    ).toBe(callError);
    expect(routedUnknownOf({ errors: [], skip: [OutboundCallError.Unreconciled.code] }, err)).toBe(
      callError,
    );

    const { trees } = makeStores();
    const warn = vi.fn();
    await keptUnknownCalls(undefined, TREE, err);
    await keptUnknownCalls({ trees: undefined }, TREE, err);
    await keptUnknownCalls(
      { trees, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      TREE,
      new Error("not unknown"),
    );
    await listedUnknownCalls(trees, TREE, new Error("not unknown"));
    await keptUnknownCallsOf(
      { trees },
      {
        execution: { tenant: { tenantId: "acme" }, executionId: "run-1", root: undefined } as never,
      },
      new Error("not unknown"),
    );

    const failingTrees = {
      findByIdInTree: () => Promise.reject(new Error("store down")),
      saveIfAbsentInTree: () => Promise.reject(new Error("store down")),
      removeTree: () => Promise.resolve(),
      findAllByIdInTree: () => Promise.resolve([]),
    } as never;
    await keptUnknownCalls(
      {
        trees: failingTrees,
        log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      },
      TREE,
      err,
    );
    expect(warn).toHaveBeenCalledWith("hold.call-not-listed", expect.stringContaining("pay (k1)"), {
      executionId: "e1",
      tenantId: "acme",
    });

    expect(cutOffByCancelKey("step-k")).toBe("@agboss/cut-off-by-cancel/step-k");

    const cancelCtrl = new AbortController();
    cancelCtrl.abort(new ExecutionCancelledError({ message: "cancelled" }));
    const frameBase = (over: Record<string, unknown> = {}) => ({
      execution: { tenant: { tenantId: "acme" }, executionId: "run-1", signal: cancelCtrl.signal },
      whole: cancelCtrl.signal,
      step: {
        idempotencyKey: "sk-1",
        compensates: undefined,
        component: { type: FcPay },
      },
      hold: {
        unknown: new Map([
          [
            "id-1",
            { name: "pay", callId: "k1", identity: "id-1", executionId: "e1", error: callError },
          ],
        ]),
      },
      ...over,
    });

    await expect(
      withCallsCutOff({ trees }, frameBase() as never, () => Promise.reject(new Error("aborted"))),
    ).rejects.toThrow("aborted");
    expect(await trees.findByIdInTree(TREE, cutOffByCancelKey("sk-1"))).toBe(true);

    const stores2 = makeStores();
    await withCallsCutOff(
      { trees: stores2.trees },
      frameBase({
        step: { idempotencyKey: "sk-ret", compensates: undefined, component: { type: FcPay } },
      }) as never,
      () => Promise.resolve("ok"),
    );
    expect(await stores2.trees.findByIdInTree(TREE, cutOffByCancelKey("sk-ret"))).toBeUndefined();

    await expect(
      withCallsCutOff(
        { trees: stores2.trees },
        frameBase({
          step: { idempotencyKey: "sk-comp", compensates: "x", component: { type: FcPay } },
        }) as never,
        () => Promise.reject(new Error("x")),
      ),
    ).rejects.toThrow("x");
    expect(await stores2.trees.findByIdInTree(TREE, cutOffByCancelKey("sk-comp"))).toBeUndefined();

    await expect(
      withCallsCutOff(
        { trees: stores2.trees },
        frameBase({
          step: {
            idempotencyKey: "sk-plain",
            compensates: undefined,
            component: { type: FcPlain },
          },
        }) as never,
        () => Promise.reject(new Error("x")),
      ),
    ).rejects.toThrow("x");
    expect(await stores2.trees.findByIdInTree(TREE, cutOffByCancelKey("sk-plain"))).toBeUndefined();

    await expect(
      withCallsCutOff(undefined, frameBase() as never, () => Promise.reject(new Error("x"))),
    ).rejects.toThrow("x");
  });

  it("handles step-hold and frame-hold utilities directly", async () => {
    expect(() => {
      assertStepMayCall();
    }).not.toThrow();

    const hold: StepHold = {};
    const calls: CallsUnderWay = new Map([
      [
        "id-1",
        () => ({
          name: "pay",
          callId: "k1",
          identity: "id-1",
          executionId: "e1",
          error: new Error("u"),
        }),
      ],
    ]);
    keptUnderWay(hold, calls);
    expect(calls.size).toBe(0);
    expect(hold.unknown?.size).toBe(1);

    const live = new AbortController();
    const cancelled = new AbortController();
    cancelled.abort(new ExecutionCancelledError({ message: "c" }));
    const paused = new AbortController();
    paused.abort(new Error("stopped"));
    expect(isRemembered(cancelled.signal)).toBe(true);
    expect(isRemembered(live.signal)).toBe(true);
    expect(isRemembered(live.signal, new ExecutionLeaseLostError({ rootExecutionId: "r1" }))).toBe(
      false,
    );
    expect(isRemembered(paused.signal)).toBe(false);

    expect(() => {
      assertNoHold(hold, "id-1");
    }).not.toThrow();
    expect(() => {
      assertNoHold(hold, "other");
    }).toThrow(CallOutcomeUnknownError);
    expect(() => {
      assertNoHold(hold);
    }).toThrow(CallOutcomeUnknownError);

    expect(heldEndOf(hold, new Error("inner"), live.signal)).toBeInstanceOf(
      CallOutcomeUnknownError,
    );

    await expect(
      runInFrame(
        {
          execution: {
            tenant: { tenantId: "acme" },
            executionId: "run-1",
            threadId: "t-1",
            workflow: { name: "wf", version: "1", startedVersion: "1" },
            values: {},
            signal: live.signal,
          },
          step: { nodeId: "n", component: { name: "n", kind: "action" }, visitNumber: 1 },
          services: {},
          hold,
        } as never,
        () => {
          expect(currentFrame()?.hold.unknown?.size).toBe(1);
          forgetUnknownCalls(["id-1"]);
          expect(currentFrame()?.hold.unknown?.size).toBe(0);
          hold.error = new Error("hard hold");
          expect(() => {
            assertStepMayCall();
          }).toThrow("hard hold");
          return Promise.resolve();
        },
      ),
    ).rejects.toThrow("hard hold");
  });
});
