/**
 * #1843 / #1458 / #1763 (shard `fence-checkpoint`): direct unit tests for `calls-asked.ts`,
 * `framework-hold.ts`, `held-effects.ts`, `hold-of-calls.ts`, `hold-commands.ts`,
 * `hold-changes.ts`, `hold-reason.ts`, `on-lift.ts`, `planned-or-held.ts`, `hold-errors.ts`,
 * `unknown-calls.ts`, `unknown-effects-text.ts`, `step-hold.ts`, `frame-hold.ts`, and
 * `unseal-error.ts`.
 */
import { createHash } from "node:crypto";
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
      findOpenRootsByThread: () => Promise.resolve([]),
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

    const expectedAskKey = `@agboss/call-asked/${createHash("sha256").update("call-1").digest("hex")}/1`;
    expect(await trees.findByIdInTree(TREE, expectedAskKey)).toEqual({
      askedAt: 100,
      liftedEpoch: 10,
      heldAt: 200,
      holdEpoch: 1,
    });
    expect(await trees.findByIdInTree(TREE, "@agboss/call-asked-lifted/7")).toEqual({
      heldAt: 50,
      holdEpoch: 3,
    });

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

    // Completed call marked needsUndoByHand must remain unknown
    const storesHand = makeStores();
    const holdHand = await storesHand.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await keepUnknownEffects({ trees: storesHand.trees, tree: TREE }, "run-1", [
      { name: "hand", callId: "k-hand", executionId: "run-1", needsUndoByHand: true },
    ]);
    const completedCalls = makeSurface(storesHand, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
      },
    });
    expect((await heldEffectsOf(completedCalls, { ...TREE, hold: holdHand })).length).toBe(1);
    expect(
      await areItsCallsSettled(completedCalls, {
        ...TREE,
        hold: { ...holdHand, reason: HoldReason.NoCompatibleBuild },
      }),
    ).toBe(false);

    // Empty effects list is not settled by calls alone
    const storesEmpty = makeStores();
    const holdEmpty = await storesEmpty.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    expect(await areItsCallsSettled(makeSurface(storesEmpty), { ...TREE, hold: holdEmpty })).toBe(
      false,
    );

    // Single completed call IS settled, even when another tree has no callId with isAskable
    const storesOne = makeStores();
    const holdOne = await storesOne.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await keepUnknownEffects({ trees: storesOne.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "k-only", executionId: "run-1" },
    ]);
    const oneCompleted = makeSurface(storesOne, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
      },
    });
    expect(await areItsCallsSettled(oneCompleted, { ...TREE, hold: holdOne })).toBe(true);
    expect(
      await areItsCallsSettled(oneCompleted, {
        ...TREE,
        hold: { ...holdOne, reason: HoldReason.NoCompatibleBuild },
      }),
    ).toBe(false);

    // Action marked isAskable without callId must not crash or look up asks
    const storesNoCallAsk = makeStores();
    const holdNoCallAsk = await storesNoCallAsk.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await keepUnknownEffects({ trees: storesNoCallAsk.trees, tree: TREE }, "run-1", [
      { name: "act-ask", executionId: "run-1", isAskable: true },
    ]);
    const shownNoCall = await heldEffectsOf(makeSurface(storesNoCallAsk), {
      ...TREE,
      hold: holdNoCallAsk,
    });
    expect(shownNoCall).toEqual([{ name: "act-ask", executionId: "run-1" }]);

    // A mixed effect with a callId prevents areItsCallsSettled even when both calls are Completed
    const storesMixed = makeStores();
    const holdMixed = await storesMixed.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    await keepUnknownEffects({ trees: storesMixed.trees, tree: TREE }, "run-1", [
      { name: "c-ok", callId: "k-ok", executionId: "run-1" },
      {
        name: "c-mixed",
        callId: "k-mixed",
        executionId: "run-1",
        mixed: { own: ["step-a"], others: [] },
      },
    ]);
    const mixedCompleted = makeSurface(storesMixed, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
      },
    });
    expect(await areItsCallsSettled(mixedCompleted, { ...TREE, hold: holdMixed })).toBe(false);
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

    const storesNoLedger = makeStores();
    await keepUnknownEffects({ trees: storesNoLedger.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "k1", executionId: "run-1" },
    ]);
    await storesNoLedger.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    const noLedger = makeSurface(storesNoLedger, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
        findAllByTenantIdAndRootExecutionId: findAll,
      },
      costLedger: undefined,
      log,
    });
    expect(await liftedOnceSettled(noLedger, TREE, {})).toBe(true);
    expect(findAll).not.toHaveBeenCalled();

    const storesNoFindAll = makeStores();
    await keepUnknownEffects({ trees: storesNoFindAll.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "k1", executionId: "run-1" },
    ]);
    await storesNoFindAll.leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.EffectOutcomeUnknown,
    });
    const noFindAll = makeSurface(storesNoFindAll, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
      },
      costLedger: { saveAll },
      log,
    });
    expect(await liftedOnceSettled(noFindAll, TREE, {})).toBe(true);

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

    const findSpy = vi.spyOn(stores.trees, "findByIdInTree");
    await raisedHold(
      { deps: baseDeps as never, leases: stores.leases as never },
      state,
      HoldReason.TakeoverLimit,
    );
    expect(findSpy).not.toHaveBeenCalled();
    expect(warn.mock.calls[0]?.[1]).toContain("its process died again and again");

    // Non-EffectOutcomeUnknown hold does not retry through keptForNext
    const failOnceLeases = {
      raiseFrameworkHold: vi.fn().mockRejectedValueOnce(new Error("transient")),
    };
    await expect(
      raisedHold(
        { deps: baseDeps as never, leases: failOnceLeases as never },
        state,
        HoldReason.TakeoverLimit,
      ),
    ).rejects.toThrow("transient");
    expect(failOnceLeases.raiseFrameworkHold).toHaveBeenCalledTimes(1);

    // EffectOutcomeUnknown hold lists unknown calls into trees and records named effects in history
    const stores2 = makeStores();
    const callErr = new CallOutcomeUnknownError([
      {
        name: "charge",
        callId: "c-listed",
        identity: "id-1",
        executionId: "run-1",
        error: new Error("timeout"),
      },
    ]);
    await keepUnknownEffects({ trees: stores2.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "c1", executionId: "run-1" },
    ]);
    const raiseSpy = vi.spyOn(stores2.leases, "raiseFrameworkHold");
    await raisedHold(
      {
        deps: { ...baseDeps, compensation: { trees: stores2.trees } } as never,
        leases: stores2.leases as never,
      },
      state,
      HoldReason.EffectOutcomeUnknown,
      callErr,
    );
    expect(warn.mock.calls[1]?.[1]).toContain("may have been carried out");
    expect(warn.mock.calls[1]?.[1]).toContain("After that the execution goes on");
    expect(raiseSpy.mock.calls[0]?.[2]?.reason).toBe(
      `${HoldReason.EffectOutcomeUnknown}: pay (call c1) of run-1, charge (call c-listed) of run-1`,
    );

    // Empty effects uses bare reason
    const storesEmpty = makeStores();
    const raiseEmpty = vi.spyOn(storesEmpty.leases, "raiseFrameworkHold");
    await raisedHold(
      {
        deps: { ...baseDeps, compensation: { trees: storesEmpty.trees } } as never,
        leases: storesEmpty.leases as never,
      },
      state,
      HoldReason.EffectOutcomeUnknown,
    );
    expect(raiseEmpty.mock.calls[0]?.[2]?.reason).toBe(HoldReason.EffectOutcomeUnknown);

    // Missing trees still works for EffectOutcomeUnknown with a CallOutcomeUnknownError
    const noTreesDeps = { ...baseDeps, compensation: undefined };
    const stores3 = makeStores();
    await raisedHold(
      { deps: noTreesDeps as never, leases: stores3.leases as never },
      state,
      HoldReason.EffectOutcomeUnknown,
      callErr,
    );
    expect(warn.mock.calls[3]?.[1]).toContain("After that the execution goes on");
  });

  it("wraps EffectOutcomeUnknown store failure via keptForNext, skips marking other holds, and handles isUnread", async () => {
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

    // keptForNext wraps store failure as ExecutionLeaseLostError for EffectOutcomeUnknown and logs state + label
    const storesRetry = makeStores();
    const retrySpy = vi
      .spyOn(storesRetry.leases, "raiseFrameworkHold")
      .mockRejectedValueOnce(new Error("blip"));
    warn.mockClear();
    await expect(
      raisedHold(
        {
          deps: { ...baseDeps, compensation: { trees: storesRetry.trees } } as never,
          leases: storesRetry.leases as never,
        },
        state,
        HoldReason.EffectOutcomeUnknown,
      ),
    ).rejects.toThrow("the hold for unknown outcomes of execution run-1 could not be finished");
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toContain("the hold for unknown outcomes");
    expect(warn.mock.calls[0]?.[2]).toEqual({ executionId: "run-1", tenantId: "acme" });

    // Existing hold with a different reason does not mark effects told
    const storesOther = makeStores();
    await storesOther.leases.raiseFrameworkHold(TREE, { reason: HoldReason.TakeoverLimit });
    await keepUnknownEffects({ trees: storesOther.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "c1", executionId: "run-1" },
    ]);
    const saveSpy = vi.spyOn(storesOther.trees, "saveIfAbsentInTree");
    await raisedHold(
      {
        deps: { ...baseDeps, compensation: { trees: storesOther.trees } } as never,
        leases: storesOther.leases as never,
      },
      state,
      HoldReason.EffectOutcomeUnknown,
    );
    expect(saveSpy).not.toHaveBeenCalled();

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

  it("heldOutputOf defaults isUnread to false and reads checkpoint", async () => {
    const warn = vi.fn();
    const deps = {
      log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
      build: { buildId: "b1" },
      compensation: undefined,
      tracing: undefined,
      config: { name: "wf" },
      graph: { getState: () => Promise.reject(new Error("boom")) },
      checkpointer: { getTuple: () => Promise.resolve(undefined) },
    };
    const state = { runId: "run-1", tenantId: "acme", threadId: "t-1", startedVersion: "1" };
    const readOut = await heldOutputOf(deps as never, state, {
      reason: HoldReason.TakeoverLimit,
    });
    expect(readOut.path).toEqual([]);
    expect(warn.mock.calls[0]?.[0]).toBe("execution.cancelled-checkpoint-unread");

    warn.mockClear();
    const restDefault = await restingOutputOf(deps as never, state);
    expect(restDefault.path).toEqual([]);
    expect(warn.mock.calls[0]?.[0]).toBe("execution.cancelled-checkpoint-unread");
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
    expect(unknownEffectsText([{ name: "c1", callId: "k1", executionId: "e1" }])).toBe(
      "may have been carried out, and nobody knows: c1 (call k1) of e1. Ask the other system, then settle each (app.settleOutboundCall, agboss executions settle-outbound <id>): a settled call is not sent again",
    );
    expect(
      unknownEffectsText([{ name: "p1", callId: "k2", executionId: "e1", needsUndoByHand: true }]),
    ).toBe(
      "made a call that was carried out, and what undoes it cannot be told: p1 (call k2) of e1. Undo it by hand, then stop the execution (app.stop); a lift tries once more to learn it from the step",
    );
    expect(
      unknownEffectsText([
        { name: "m1", executionId: "e1", mixed: { own: ["step-a"], others: [] } },
      ]),
    ).toBe(
      "took effect and is not undone, because its undo would reach more than the step's own work, or nobody can say that it would not: m1 of e1 (its own effects: step-a)",
    );
    expect(unknownEffectsText([{ name: "a1", executionId: "e1" }])).toBe(
      "may have taken effect, and nothing undoes it: a1 of e1 — the instance that ran it was lost, and it did not succeed in a run after that; if the flow went on another way, that way may have done the same once more. A workflow is named when it is not known which of its actions ran. Look where the effect would be, undo it by hand if it is there, then lift the hold",
    );
    const text = unknownEffectsText(
      [
        { name: "c1", callId: "k1", executionId: "e1" },
        { name: "p1", callId: "k2", executionId: "e1", needsUndoByHand: true },
        { name: "m1", executionId: "e1", mixed: { own: ["step-a"], others: [] } },
        { name: "a1", executionId: "e1" },
      ],
      "ends",
    );
    expect(text).toContain(". After that the execution, which was asked to end, ends");
    expect(text).toContain("settled call is not sent again. made a call");
    expect(text).toContain("from the step. took effect and is not undone");
    expect(text).toContain("step-a). may have taken effect");
  });

  it("handles routedUnknownOf, keptUnknownCalls, listedUnknownCalls, and withCallsCutOff", async () => {
    const callError = new Error("socket");
    const err = new CallOutcomeUnknownError([
      { name: "pay", callId: "k1", identity: "id-1", executionId: "e1", error: callError },
    ]);
    expect(routedUnknownOf({ errors: [] }, new Error("other"))).toBeUndefined();
    expect(
      routedUnknownOf({ errors: [], skip: [OutboundCallError.Unreconciled.code] }, new Error("x")),
    ).toBeUndefined();
    expect(
      routedUnknownOf(
        { errors: [], skip: [OutboundCallError.Unreconciled.code] },
        new CallOutcomeUnknownError([]),
      ),
    ).toBeUndefined();
    expect(routedUnknownOf({ errors: [] }, err)).toBeUndefined();
    expect(
      routedUnknownOf(
        {
          errors: [
            { error: undefined, target: "skip" } as never,
            { error: OutboundCallError.Unreconciled, target: "t" } as never,
          ],
        },
        err,
      ),
    ).toBe(callError);
    expect(
      routedUnknownOf({ errors: [{ error: undefined, target: "skip" } as never] }, err),
    ).toBeUndefined();
    expect(routedUnknownOf({ errors: [], skip: [OutboundCallError.Unreconciled.code] }, err)).toBe(
      callError,
    );
    // Forget removes the routed call's identity from the current frame's hold
    const routedHold: StepHold = {
      unknown: new Map([
        [
          "id-1",
          { name: "pay", callId: "k1", identity: "id-1", executionId: "e1", error: callError },
        ],
      ]),
    };
    await runInFrame(
      {
        execution: {
          tenant: { tenantId: "acme" },
          executionId: "run-1",
          threadId: "t-1",
          workflow: { name: "wf", version: "1", startedVersion: "1" },
          values: {},
          signal: new AbortController().signal,
        },
        step: { nodeId: "n", component: { name: "n", kind: "action" }, visitNumber: 1 },
        services: {},
        hold: routedHold,
      } as never,
      () => {
        expect(
          routedUnknownOf({ errors: [], skip: [OutboundCallError.Unreconciled.code] }, err),
        ).toBe(callError);
        expect(routedHold.unknown?.size).toBe(0);
        return Promise.resolve();
      },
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
    expect(warn).not.toHaveBeenCalled();
    const saveEmpty = vi.spyOn(trees, "saveIfAbsentInTree");
    expect(saveEmpty).not.toHaveBeenCalled();
    await listedUnknownCalls(trees, TREE, new Error("not unknown"));
    expect(saveEmpty).not.toHaveBeenCalled();
    await listedUnknownCalls(trees, TREE, err);
    expect(saveEmpty).toHaveBeenCalled();
    await keptUnknownCallsOf(
      { trees },
      {
        execution: { tenant: { tenantId: "acme" }, executionId: "run-1", root: undefined } as never,
      },
      new Error("not unknown"),
    );
    saveEmpty.mockClear();
    await keptUnknownCallsOf(
      { trees },
      {
        execution: { tenant: { tenantId: "acme" }, executionId: "run-2", root: undefined } as never,
      },
      err,
    );
    expect(saveEmpty).toHaveBeenCalled();
    saveEmpty.mockClear();
    const saveFail = vi.spyOn(trees, "saveIfAbsentInTree").mockRejectedValueOnce(new Error("blip"));
    await withCallsCutOff(
      { trees, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      {
        execution: {
          tenant: { tenantId: "acme" },
          executionId: "run-cut",
          signal: AbortSignal.abort(new ExecutionCancelledError({ message: "c" })),
        },
        whole: undefined,
        step: { idempotencyKey: "sk-cut", compensates: undefined, component: { type: FcPay } },
        hold: undefined,
      } as never,
      () => Promise.reject(new Error("cut")),
    ).catch(() => undefined);
    expect(warn.mock.calls.at(-1)?.[1]).toContain("the cut-off mark of step sk-cut");
    expect(warn.mock.calls.at(-1)?.[2]).toEqual({ executionId: "run-cut", tenantId: "acme" });
    saveFail.mockRestore();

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

    // Non-cancelled frame does not list calls or mark cut-off
    const storesLive = makeStores();
    const liveCtrl = new AbortController();
    await expect(
      withCallsCutOff(
        { trees: storesLive.trees },
        frameBase({
          execution: {
            tenant: { tenantId: "acme" },
            executionId: "run-1",
            signal: liveCtrl.signal,
          },
          whole: liveCtrl.signal,
          step: { idempotencyKey: "sk-live", compensates: undefined, component: { type: FcPay } },
        }) as never,
        () => Promise.reject(new Error("live-fail")),
      ),
    ).rejects.toThrow("live-fail");
    expect(
      await storesLive.trees.findByIdInTree(TREE, cutOffByCancelKey("sk-live")),
    ).toBeUndefined();

    // Cancelled frame with unknown calls lists them in trees
    const storesList = makeStores();
    await expect(
      withCallsCutOff(
        { trees: storesList.trees },
        frameBase({
          step: { idempotencyKey: "sk-list", compensates: undefined, component: { type: FcPay } },
        }) as never,
        () => Promise.reject(new Error("listed")),
      ),
    ).rejects.toThrow("listed");
    expect(await storesList.trees.findByIdInTree(TREE, "@agboss/effects-unknown/0")).toBeDefined();

    // Cancelled frame with undefined log does not crash when listing fails
    await keptUnknownCalls({ trees: failingTrees, log: undefined }, TREE, err);
    warn.mockClear();
    await keptUnknownCalls(
      { trees: undefined, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } },
      TREE,
      err,
    );
    expect(warn).not.toHaveBeenCalled();

    // Cancelled frame with hold: {} (unknown undefined) does not throw or warn
    const storesEmptyHold = makeStores();
    await expect(
      withCallsCutOff(
        {
          trees: storesEmptyHold.trees,
          log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
        },
        frameBase({
          hold: {},
          step: {
            idempotencyKey: "sk-empty-hold",
            compensates: undefined,
            component: { type: FcPlain },
          },
        }) as never,
        () => Promise.reject(new Error("empty-hold")),
      ),
    ).rejects.toThrow("empty-hold");
    expect(warn).not.toHaveBeenCalled();

    // Cancelled failing undoable step with undefined trees skips markCutOffStep without warning
    await expect(
      withCallsCutOff(
        { trees: undefined, log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } },
        frameBase() as never,
        () => Promise.reject(new Error("no-trees")),
      ),
    ).rejects.toThrow("no-trees");
    expect(warn).not.toHaveBeenCalled();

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

    let caughtByMayCall: unknown;
    const hardHold = new Error("hard hold");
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
          hold.error = hardHold;
          try {
            assertStepMayCall();
          } catch (error) {
            caughtByMayCall = error;
          }
          return Promise.resolve();
        },
      ),
    ).rejects.toBe(hardHold);
    expect(caughtByMayCall).toBe(hardHold);
  });
});

describe("equivalent-mutant review disproofs", () => {
  it("selectedPage returns an empty list when executionId changes between filter capture and lookup", async () => {
    const stores = makeStores();
    const surface = makeSurface(stores);
    let reads = 0;
    const query = {
      get executionId(): string | undefined {
        reads += 1;
        return reads === 1 ? undefined : "missing-exec";
      },
    };

    expect(await selectedPage(surface, query, 10)).toEqual({ trees: [] });
  });

  it("liftedOnceSettled does not read log or calls when costLedger is undefined", async () => {
    const stores = makeStores();
    await keepUnknownEffects({ trees: stores.trees, tree: TREE }, "run-1", [
      { name: "pay", callId: "call-1" },
    ]);
    await stores.leases.raiseFrameworkHold(TREE, { reason: HoldReason.EffectOutcomeUnknown });
    const base = makeSurface(stores, {
      calls: {
        findByTenantIdAndIdempotencyKey: () =>
          Promise.resolve({ status: OutboundCallStatus.Completed } as never),
        findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]),
      },
    });
    let logReads = 0;
    let callsReadsAfterSettle = 0;
    let settled = false;
    const surface: HoldSurface = {
      ...base,
      costLedger: undefined,
      get log(): HoldSurface["log"] {
        if (settled) logReads += 1;
        return {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        };
      },
      get calls(): HoldSurface["calls"] {
        if (settled) callsReadsAfterSettle += 1;
        return {
          findByTenantIdAndIdempotencyKey: () => {
            settled = true;
            return Promise.resolve({ status: OutboundCallStatus.Completed } as never);
          },
          findAllByTenantIdAndRootExecutionId: () => Promise.resolve([]),
        };
      },
    };

    expect(await liftedOnceSettled(surface, TREE, {})).toBe(true);
    expect(logReads).toBe(0);
    expect(callsReadsAfterSettle).toBe(0);
  });

  it("keptUnknownCallsOf does not touch frame.execution when the error is not a CallOutcomeUnknownError", async () => {
    const stores = makeStores();
    let executionReads = 0;
    const frame = {
      get execution(): Parameters<typeof keptUnknownCallsOf>[1]["execution"] {
        executionReads += 1;
        throw new Error("execution should not be read");
      },
    };

    await keptUnknownCallsOf({ trees: stores.trees }, frame, new Error("plain failure"));
    expect(executionReads).toBe(0);
  });
});
