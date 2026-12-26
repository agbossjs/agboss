/**
 * Behavioral unit tests for `outbound-call-business.ts`, `outbound-call-endings.ts`, and
 * `outbound-call-join.ts` covering branches that integration tests rarely observe together.
 */
import { describe, expect, it, vi } from "vitest";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { checkedCall } from "../../src/app/outbound-call-business.js";
import { cancelledBy, refuseSettled, replayed } from "../../src/app/outbound-call-endings.js";
import { joinedOrMade, owning, pausedForHolder } from "../../src/app/outbound-call-join.js";
import { damagedCall } from "../../src/app/hold-reason.js";
import type { CallAnswer, LiveCall } from "../../src/app/outbound-call-answer.js";
import type { CallRun } from "../../src/app/outbound-call-parts.js";
import { effectsOfStep, keyedEffectsOf } from "../../src/flow/context/effect-makers.js";
import { runInFrame, type FrameLease } from "../../src/flow/context/frame.js";
import { assertStepMayCall } from "../../src/flow/context/step-hold.js";
import { OutboundCallLeaseState } from "../../src/infrastructure/execution-audit-log.repository.js";
import { Reliance } from "../../src/infrastructure/effect-undo.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/infrastructure/outbound-call.repository.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { OutboundCallSendStatus, Reconciliation, Ttl } from "../../src/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { effectKeyForTesting } from "../../src/testing/contracts/effect-key.js";
import { seconds } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { outboundFrame, rejectionOf } from "../helpers/outbound-frame.js";

function keyFor(
  executionId: string,
  nodeId: string,
  stepIdempotencyKey: string,
  visitNumber: number,
  options: { readonly businessKey?: string; readonly isCompensation?: boolean },
) {
  const business =
    options.businessKey === undefined
      ? {}
      : {
          businessKey: options.businessKey,
          fingerprint: "fp-1",
          businessKeyHash: "a1b2c3d4e5f6",
        };
  const compensation = options.isCompensation === true ? { isCompensation: true as const } : {};
  return effectKeyForTesting({
    scopeKey: `default:${executionId}`,
    tenantId: "default",
    leaseExecutionId: executionId,
    token: 1,
    idempotencyKey: stepIdempotencyKey,
    name: "charge",
    origin: { executionId, nodeId, visitNumber },
    ...business,
    ...compensation,
  });
}

function makeRun(
  overrides: {
    readonly executionId?: string;
    readonly businessKey?: string;
    readonly isCompensation?: boolean;
    readonly isForUndo?: boolean;
    readonly owners?: Set<string>;
    readonly live?: Map<string, LiveCall>;
    readonly signal?: AbortSignal;
    readonly clock?: VirtualClock;
    readonly repository?: Partial<CallRun<object, object>["parts"]["repository"]>;
    readonly services?: Partial<CallRun<object, object>["frame"]["services"]>;
    readonly lease?: Partial<FrameLease>;
    readonly visitNumber?: number;
  } = {},
): CallRun<object, object> {
  const clock = overrides.clock ?? new VirtualClock();
  const base = testFrame();
  const executionId = overrides.executionId ?? base.execution.executionId;
  const visitNumber = overrides.visitNumber ?? 1;
  const lease: FrameLease = {
    tenantId: "default",
    leaseExecutionId: executionId,
    scopeKey: `default:${executionId}`,
    token: 1,
    trustedUntil: Number.POSITIVE_INFINITY,
    isYielded: false,
    assertHeld: () => undefined,
    renewNow: () => Promise.resolve(),
    enterStep: () => Promise.resolve(() => undefined),
    ...overrides.lease,
  };
  const step = {
    ...base.step,
    idempotencyKey: `${executionId}:pay:${String(visitNumber)}`,
    visitNumber,
    ...(overrides.isForUndo === true ? { isForUndo: true } : {}),
  };
  const frame = {
    ...base,
    execution: {
      ...base.execution,
      executionId,
      lease,
      ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    },
    step,
    hold: {},
    services: { ...overrides.services },
  } as CallRun<object, object>["frame"];
  const key = keyFor(executionId, step.nodeId, step.idempotencyKey, visitNumber, overrides);
  const of = outboundFrame();
  const repository = Object.assign(of.store, overrides.repository);
  return {
    parts: {
      repository,
      requiresMask: false,
      live: overrides.live ?? new Map(),
      owners: overrides.owners ?? new Set(),
      log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      clock,
    },
    key,
    options: {
      name: "charge",
      target: "stripe",
      operation: "charge",
      request: {},
      send: () => ({}),
      timeout: seconds(5),
      ttl: Ttl.Forever,
      maxPayloadSize: 65_536 as never,
      onUnknown: "hold",
      notSent: { trust: "lookup" } as never,
      isLookup: true,
      isDefiniteFailure: () => false,
      reconcile: () => Reconciliation.notExecuted(),
    },
    frame,
    idempotencyKey: "wire-key-1",
    answer: { isAnswered: false } satisfies CallAnswer,
  };
}

function makeRecord(overrides: Partial<OutboundCallRecord> = {}): OutboundCallRecord {
  return {
    tenantId: "default",
    name: "charge",
    rootExecutionId: "execution-1",
    executionId: "execution-1",
    workflow: "wf",
    target: "stripe",
    operation: "charge",
    idempotencyKey: "wire-key-1",
    request: "{}",
    attempt: 1,
    attemptOwner: "owner-1",
    step: { nodeId: "node-1", visitNumber: 1 },
    status: OutboundCallStatus.Pending,
    token: 1,
    leaseExecutionId: "execution-1",
    recordedAt: "2026-01-05T09:00:00.000Z",
    attemptStartedAt: "2026-01-05T09:00:00.000Z",
    firstAttemptStartedAt: "2026-01-05T09:00:00.000Z",
    ...overrides,
  };
}

describe("outbound-call-business: checkedCall with multiple pending attempts", () => {
  it("treats the call as live when at least one attempt owner is live, without calling leaseStateOf", async () => {
    const leaseStateOf = vi.fn(() => Promise.resolve(OutboundCallLeaseState.LeaseClosed));
    const run = makeRun({
      owners: new Set(["live-owner"]),
      repository: { leaseStateOf },
    });
    const found = makeRecord({
      attemptOwner: "dead-owner",
      leaseExecutionId: "other-exec",
      otherAttempts: [
        {
          tenantId: "default",
          leaseExecutionId: "third-exec",
          token: 1,
          attemptOwner: "live-owner",
        },
      ],
    });

    await expect(checkedCall(run, found)).rejects.toBeInstanceOf(OutboundCallError.InFlight);
    expect(leaseStateOf).not.toHaveBeenCalled();

    const undoRun = makeRun({
      isCompensation: true,
      owners: new Set(["live-owner"]),
      repository: { leaseStateOf },
    });
    await expect(checkedCall(undoRun, found)).resolves.toBe(OutboundCallLeaseState.Live);
    expect(leaseStateOf).not.toHaveBeenCalled();
  });
});

describe("outbound-call-endings: refuseSettled, replayed, cancelledBy", () => {
  it("refuseSettled releases cost, declines only when maker is this execution, and throws NotExecuted with all fields", () => {
    const releaseBudgetReservation = vi.fn();
    const ownRun = makeRun({
      businessKey: "order:1",
      services: { releaseBudgetReservation },
    });
    const ownSettled = makeRecord({
      status: OutboundCallStatus.Failed,
      businessKey: "order:1",
      fingerprint: "fp-1",
      attemptOwner: "owner-own",
      executionId: ownRun.frame.execution.executionId,
      step: { nodeId: ownRun.frame.step.nodeId, visitNumber: ownRun.frame.step.visitNumber },
      settlement: {
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "nope",
        settledAt: "2026-01-05T10:00:00.000Z",
      },
    });

    let thrown: unknown;
    try {
      refuseSettled(ownRun, ownSettled);
    } catch (error) {
      thrown = error;
    }
    expect(releaseBudgetReservation).toHaveBeenCalledWith("wire-key-1");
    expect(thrown).toBeInstanceOf(OutboundCallError.NotExecuted);
    expect(thrown).toMatchObject({
      call: "charge",
      target: "stripe",
      operation: "charge",
      idempotencyKey: "wire-key-1",
    });
    expect(keyedEffectsOf(ownRun.frame.step)).toMatchObject([
      { maker: "owner-own", isDeclined: true },
    ]);

    // maker unknown (different executionId on attempt 1 with no step -> replayedFromOf is undefined)
    const otherRun = makeRun({
      businessKey: "order:1",
      services: { releaseBudgetReservation },
    });
    const unknownMakerSettled = makeRecord({
      status: OutboundCallStatus.Failed,
      businessKey: "order:1",
      fingerprint: "fp-1",
      attempt: 1,
      executionId: "another-exec",
      step: undefined,
      attemptOwner: "owner-other",
      settlement: {
        outcome: "not-executed",
        actor: { id: "ada" },
        reason: "nope",
        settledAt: "2026-01-05T10:00:00.000Z",
      },
    });
    expect(() => {
      refuseSettled(otherRun, unknownMakerSettled);
    }).toThrow(OutboundCallError.NotExecuted);
    expect(keyedEffectsOf(otherRun.frame.step)).toEqual([]);
  });

  it("replayed notes maker, relies on cross-execution rows, uses endedAt vs clock.now(), and books cost", async () => {
    const clock = new VirtualClock();
    const endedAtIso = "2026-01-05T12:34:56.000Z";
    const cost = {
      usd: 0.4,
      ledgerId: "outbound:wire-key-1:price",
      service: "outbound:stripe",
      counters: [],
    };
    const reportUsage = vi.fn();
    const releaseBudgetReservation = vi.fn();
    const relyOn = vi.fn((_key, _req) =>
      Promise.resolve({
        reliance: Reliance.Relied as const,
        record: makeRecord({
          status: OutboundCallStatus.Completed,
          businessKey: "order:2",
          fingerprint: "fp-1",
          executionId: "other-exec",
          attemptOwner: "owner-other",
          result: '{"ok":true}',
          endedAt: endedAtIso,
          cost,
        }),
      }),
    );

    const run = makeRun({
      businessKey: "order:2",
      clock,
      repository: { relyOn },
      services: { reportUsage, releaseBudgetReservation },
    });
    const read = makeRecord({
      status: OutboundCallStatus.Completed,
      businessKey: "order:2",
      fingerprint: "fp-1",
      executionId: "other-exec",
      attemptOwner: "owner-other",
      result: '{"ok":true}',
    });

    const outcome = await replayed(run, read);
    expect(outcome).toMatchObject({
      status: OutboundCallSendStatus.Replayed,
      result: { ok: true },
    });
    expect(effectsOfStep(run.frame.step)).toMatchObject([
      { name: "charge", executionId: "other-exec" },
    ]);
    expect(relyOn).toHaveBeenCalledTimes(1);
    expect(reportUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        ledgerKey: { id: "outbound:wire-key-1:price", madeAt: new Date(endedAtIso) },
      }),
    );
    expect(releaseBudgetReservation).toHaveBeenCalledWith("wire-key-1");

    // relyOn returning Missing (undefined) causes replayed to return undefined
    const goneRun = makeRun({
      businessKey: "order:2",
      repository: {
        relyOn: () => Promise.resolve({ reliance: Reliance.Missing as const }),
      },
    });
    await expect(replayed(goneRun, read)).resolves.toBeUndefined();

    // own completed call without endedAt uses clock.now()
    const reportNow = vi.fn();
    const ownRun = makeRun({ clock, services: { reportUsage: reportNow } });
    const ownRecord = makeRecord({
      status: OutboundCallStatus.Completed,
      result: '{"ok":true}',
      endedAt: undefined,
      cost,
    });
    await replayed(ownRun, ownRecord);
    expect(reportNow).toHaveBeenCalledWith(
      expect.objectContaining({
        ledgerKey: { id: "outbound:wire-key-1:price", madeAt: clock.now() },
      }),
    );
  });

  it("cancelledBy keeps a hold error on the step frame and leaves non-hold errors alone", async () => {
    const holdErr = damagedCall(new Error("corrupt"));
    const runWithHold = makeRun();
    await expect(
      runInFrame(runWithHold.frame, async () => {
        await expect(cancelledBy(runWithHold)(holdErr)).rejects.toBe(holdErr);
        expect(() => {
          assertStepMayCall();
        }).toThrow(holdErr);
      }),
    ).rejects.toBe(holdErr);

    const plain = new Error("ordinary");
    const runPlain = makeRun();
    await runInFrame(runPlain.frame, async () => {
      await expect(cancelledBy(runPlain)(plain)).rejects.toBe(plain);
      expect("error" in runPlain.frame.hold).toBe(false);
      expect(() => {
        assertStepMayCall();
      }).not.toThrow();
    });
  });
});

describe("outbound-call-join: joinedTo, notedAs, isGiven, sharedOf, owning, pausedForHolder", () => {
  it("notes made and declined effects from the joined call and copies answer metadata on shared errors", async () => {
    const live = new Map<string, LiveCall>();
    const joiner = makeRun({ businessKey: "order:9", live });
    const firstAnswer: CallAnswer = {
      isAnswered: true,
      unknown: new OutboundCallError.Unreconciled({
        message: "unknown",
        call: "charge",
        target: "stripe",
        operation: "charge",
        idempotencyKey: "wire-key-1",
        reason: "attempt.unknown",
        detail: "dropped",
      }),
      isFailed: true,
      sentAs: "wire-key-sent",
      declined: { by: joiner.frame.execution.executionId, attemptOwner: "owner-decl" },
      made: {
        by: joiner.frame.execution.executionId,
        attemptOwner: "owner-made",
        step: joiner.key.origin,
        takenBack: () => undefined,
      },
    };
    const sharedErr = new Error("declined");
    live.set(stepIdentityOf(joiner.key), {
      fingerprint: joiner.key.fingerprint,
      outcome: Promise.reject(sharedErr),
      answer: firstAnswer,
    });

    await expect(
      joinedOrMade(joiner, () => Promise.reject(new Error("should not call"))),
    ).rejects.toBe(sharedErr);
    expect(joiner.answer.unknown).toEqual(firstAnswer.unknown);
    expect(joiner.answer.isFailed).toBe(true);
    expect(joiner.answer.sentAs).toBe("wire-key-sent");
    expect(effectsOfStep(joiner.frame.step)).toHaveLength(0);
    expect(keyedEffectsOf(joiner.frame.step)).toMatchObject([
      { maker: "owner-decl", isDeclined: true },
    ]);

    // when only `made` is present (not declined), notedAs records `made` on the step
    const liveMade = new Map<string, LiveCall>();
    const joinerMade = makeRun({ businessKey: "order:9b", live: liveMade });
    const madeAnswer: CallAnswer = {
      isAnswered: true,
      made: {
        by: joinerMade.frame.execution.executionId,
        attemptOwner: "owner-made-only",
        step: joinerMade.key.origin,
        takenBack: () => undefined,
      },
    };
    liveMade.set(stepIdentityOf(joinerMade.key), {
      fingerprint: joinerMade.key.fingerprint,
      outcome: Promise.reject(sharedErr),
      answer: madeAnswer,
    });
    await expect(
      joinedOrMade(joinerMade, () => Promise.reject(new Error("should not call"))),
    ).rejects.toBe(sharedErr);
    expect(effectsOfStep(joinerMade.frame.step)).toHaveLength(1);
    expect(keyedEffectsOf(joinerMade.frame.step)).toMatchObject([{ maker: "owner-made-only" }]);
  });

  it("retries make when ResultNotStored cannot be relied upon, and calls make when reliance returns gone", async () => {
    const live = new Map<string, LiveCall>();
    const relyOn = vi.fn(() => Promise.resolve({ reliance: Reliance.Missing as const }));
    const joiner = makeRun({ businessKey: "order:10", live, repository: { relyOn } });
    const firstAnswer: CallAnswer = {
      isAnswered: true,
      made: {
        by: "other-exec",
        attemptOwner: "owner-other",
        step: { nodeId: "n", visitNumber: 1 },
        takenBack: () => undefined,
      },
    };
    const notStored = new OutboundCallError.ResultNotStored({
      message: "no result",
      call: "charge",
      target: "stripe",
      operation: "charge",
      reason: "outbound-call.payload-too-large",
    });
    const liveKey = stepIdentityOf(joiner.key);
    const firstOutcome = Promise.reject(notStored);
    void firstOutcome.finally(() => live.delete(liveKey)).catch(() => undefined);
    live.set(liveKey, {
      fingerprint: joiner.key.fingerprint,
      outcome: firstOutcome,
      answer: firstAnswer,
    });

    const outcome = {
      status: OutboundCallSendStatus.Sent,
      result: { ok: true },
      attempt: 2,
      idempotencyKey: "wire-key-2",
    };
    const make = vi.fn(() => Promise.resolve(outcome));
    await expect(joinedOrMade(joiner, make)).resolves.toEqual(outcome);
    expect(relyOn).toHaveBeenCalledTimes(1);
    expect(make).toHaveBeenCalledTimes(1);
    expect(joiner.answer.made).toBeUndefined();
  });

  it("rethrows ResultNotStored when reliance succeeds, and shares outcome when first succeeded and relied upon", async () => {
    const live = new Map<string, LiveCall>();
    const relyOn = vi.fn(() =>
      Promise.resolve({
        reliance: Reliance.Relied as const,
        record: makeRecord({
          status: OutboundCallStatus.Completed,
          attemptOwner: "owner-other",
        }),
      }),
    );
    const joiner = makeRun({ businessKey: "order:11", live, repository: { relyOn } });
    const firstAnswer: CallAnswer = {
      isAnswered: true,
      made: {
        by: "other-exec",
        attemptOwner: "owner-other",
        step: { nodeId: "n", visitNumber: 1 },
        takenBack: () => undefined,
      },
    };
    const notStored = new OutboundCallError.ResultNotStored({
      message: "no result",
      call: "charge",
      target: "stripe",
      operation: "charge",
      reason: "outbound-call.payload-too-large",
    });
    const liveKey = stepIdentityOf(joiner.key);
    const firstOutcome = Promise.reject(notStored);
    void firstOutcome.finally(() => live.delete(liveKey)).catch(() => undefined);
    live.set(liveKey, {
      fingerprint: joiner.key.fingerprint,
      outcome: firstOutcome,
      answer: firstAnswer,
    });

    const make = vi.fn(() => Promise.reject(new Error("must not run")));
    await expect(joinedOrMade(joiner, make)).rejects.toBe(notStored);
    expect(relyOn).toHaveBeenCalledTimes(1);
    expect(make).not.toHaveBeenCalled();

    // succeeded first call whose reliance is missing -> retries make
    const live2 = new Map<string, LiveCall>();
    const relyGone = vi.fn(() => Promise.resolve({ reliance: Reliance.Missing as const }));
    const joiner2 = makeRun({
      businessKey: "order:12",
      live: live2,
      repository: { relyOn: relyGone },
    });
    const firstAnswer2: CallAnswer = {
      isAnswered: false,
      made: {
        by: "other-exec",
        attemptOwner: "owner-other",
        step: { nodeId: "n", visitNumber: 1 },
        takenBack: () => undefined,
      },
    };
    const liveKey2 = stepIdentityOf(joiner2.key);
    const firstOutcome2 = Promise.resolve({
      status: OutboundCallSendStatus.Sent,
      result: { from: "first" },
      attempt: 1,
      idempotencyKey: "wire-key-1",
    });
    void firstOutcome2.finally(() => {
      live2.delete(liveKey2);
    });
    live2.set(liveKey2, {
      fingerprint: joiner2.key.fingerprint,
      outcome: firstOutcome2,
      answer: firstAnswer2,
    });
    const fallback = {
      status: OutboundCallSendStatus.Sent,
      result: { from: "second" },
      attempt: 2,
      idempotencyKey: "wire-key-2",
    };
    const make2 = vi.fn(() => Promise.resolve(fallback));
    await expect(joinedOrMade(joiner2, make2)).resolves.toEqual(fallback);
    expect(make2).toHaveBeenCalledTimes(1);

    // unanswered error from first call with `made` set -> line 48 `notMade` clears the step note
    const live3 = new Map<string, LiveCall>();
    const joiner3 = makeRun({ businessKey: "order:13", live: live3 });
    const liveKey3 = stepIdentityOf(joiner3.key);
    const firstOutcome3 = Promise.reject(new Error("first aborted"));
    void firstOutcome3
      .finally(() => {
        live3.delete(liveKey3);
      })
      .catch(() => undefined);
    live3.set(liveKey3, {
      fingerprint: joiner3.key.fingerprint,
      outcome: firstOutcome3,
      answer: {
        isAnswered: false,
        made: {
          by: joiner3.frame.execution.executionId,
          attemptOwner: "owner-aborted",
          step: joiner3.key.origin,
          takenBack: () => undefined,
        },
      },
    });
    const make3 = vi.fn(() => Promise.resolve(fallback));
    await expect(joinedOrMade(joiner3, make3)).resolves.toEqual(fallback);
    expect(make3).toHaveBeenCalledTimes(1);
    expect(joiner3.answer.made).toBeUndefined();
    expect(effectsOfStep(joiner3.frame.step)).toEqual([]);
  });

  it("owning refuses a step run only for its undo", async () => {
    const run = makeRun({ isForUndo: true });
    const work = vi.fn(() => Promise.resolve("nope"));

    const thrown = await rejectionOf(runInFrame(run.frame, () => owning(run, "owner-1", work)));
    expect(thrown).toBeDefined();
    expect(work).not.toHaveBeenCalled();
  });

  it("pausedForHolder sleeps HOLDER_LOOK and throws if the step signal aborted", async () => {
    const clock = new VirtualClock();
    const controller = new AbortController();
    const run = makeRun({ clock, signal: controller.signal });

    const waiting = pausedForHolder(run);
    await clock.advance(seconds(1));
    await expect(waiting).resolves.toBeUndefined();

    // clock that resolves sleep even after abort -> signal.throwIfAborted() still rejects
    const reason = new Error("stopped");
    const silentSleep = {
      monotonicNow: () => 0,
      now: () => clock.now(),
      sleep: () => {
        controller.abort(reason);
        return Promise.resolve();
      },
    };
    const silentRun = makeRun({ signal: controller.signal });
    const runWithSilentClock = {
      ...silentRun,
      parts: { ...silentRun.parts, clock: silentSleep },
    };
    await expect(pausedForHolder(runWithSilentClock)).rejects.toBe(reason);
  });
});
