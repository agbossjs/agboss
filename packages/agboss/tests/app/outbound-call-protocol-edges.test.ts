/**
 * Targeted edge-case tests for `outbound-call-ambiguity.ts`, `outbound-call-attempt.ts`,
 * `outbound-call-protocol.ts`, and `outbound-call-reconcile.ts` (shard `fencing-effects-protocol`).
 */
import { describe, expect, it, vi } from "vitest";
import { keyedByRequest } from "../../src/app/outbound-call-business.js";
import { checkedRecovery } from "../../src/app/outbound-call-contract.js";
import { failedOrPending, leftPending } from "../../src/app/outbound-call-ambiguity.js";
import { sendNow } from "../../src/app/outbound-call-attempt.js";
import { sendOutboundCall } from "../../src/app/outbound-call-protocol.js";
import { reconciled } from "../../src/app/outbound-call-reconcile.js";
import type { CallRun } from "../../src/app/outbound-call-parts.js";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import {
  EffectMaker,
  effectsOfStep,
  keyedEffectsOf,
} from "../../src/flow/context/effect-makers.js";
import { currentFrame, runInFrame } from "../../src/flow/context/frame.js";
import { EffectUndoState } from "../../src/infrastructure/effect-undo.js";
import { OutboundCallEventOutcome } from "../../src/infrastructure/execution-audit-log.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { frameworkLogOf, type Logger } from "../../src/infrastructure/logger.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { mintedOwner } from "../../src/infrastructure/attempt-owner.js";
import { OutboundCallSendStatus, OutboundRecovery, Reconciliation, Ttl } from "../../src/index.js";
import type { UnknownCall } from "../../src/flow/context/frame-hold.js";
import { hours, seconds, usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { outboundFrame, rejectionOf } from "../helpers/outbound-frame.js";

const COST = {
  usd: 0.5,
  ledgerId: "outbound:k-1:price",
  service: "outbound:bank",
  counters: [
    {
      budget: "tenant-daily",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-12-25",
    },
  ],
};

const BASE_KEY_FIELDS = {
  businessKey: "order:1",
  businessKeyHash: "h-1",
  fingerprint: "fp-1",
};

function callKeyWith(
  baseKey: object,
  overrides: { readonly isBusinessKey?: boolean; readonly isCompensation?: boolean },
) {
  return Object.assign(
    {},
    baseKey,
    overrides.isBusinessKey ? BASE_KEY_FIELDS : undefined,
    overrides.isCompensation ? { isCompensation: true } : undefined,
  );
}

function trackingServices(base: object) {
  const reportedUsage: unknown[] = [];
  const released: string[] = [];
  const undone: string[] = [];
  const reserved: { id: string; amount: number }[] = [];
  const services = Object.assign({}, base, {
    countersNow: () => COST.counters,
    reserveBudget: (id: string, amount: number) => {
      reserved.push({ id, amount });
      return () => {
        undone.push(id);
      };
    },
    releaseBudgetReservation: (id: string) => {
      released.push(id);
    },
    reportUsage: (entry: unknown) => {
      reportedUsage.push(entry);
    },
  });
  return { services, reportedUsage, released, undone, reserved };
}

async function makeCallRun(
  overrides: {
    readonly isBusinessKey?: boolean;
    readonly isCompensation?: boolean;
    readonly onUnknown?: "hold" | "fail";
    readonly isDefiniteFailure?: (error: unknown) => boolean;
    readonly send?: (call: { readonly signal: AbortSignal }) => Promise<unknown>;
    readonly reconcile?: () => Promise<Reconciliation<unknown>>;
    readonly recovery?: OutboundRecovery<unknown>;
    readonly ttl?: Ttl.Forever | ReturnType<typeof hours>;
    readonly timeout?: ReturnType<typeof seconds>;
    readonly costPerCall?: ReturnType<typeof usd>;
  } = {},
) {
  const frame = outboundFrame();
  const baseKey = (await frame.keyIn("exec-1")).key;
  const key = callKeyWith(baseKey, overrides) as typeof baseKey;
  const realFrame = await frame.inFrame(key, () => Promise.resolve(currentFrame()));
  if (realFrame === undefined) throw new Error("expected frame");
  const { services, reportedUsage, released, undone, reserved } = trackingServices(
    realFrame.services,
  );
  const hold: { error?: Error; unknown?: Map<string, UnknownCall> } = {};
  const underWay = new Map<string, () => unknown>();
  const unknownOutbound = new Map<string, string>();
  const framed = { ...realFrame, services, hold, underWay, unknownOutbound };
  const rawRecovery =
    overrides.recovery ??
    OutboundRecovery.permanentLookup(
      overrides.reconcile ?? (() => Promise.resolve(Reconciliation.unknown("wait"))),
    );
  const timeout = overrides.timeout ?? seconds(15);
  const ttl = overrides.ttl ?? hours(1);
  const recovery = checkedRecovery("charge", rawRecovery, { timeout, ttl });
  const parts = {
    repository: frame.store,
    requiresMask: false,
    live: new Map(),
    owners: new Set<string>(),
    log: frameworkLogOf(asFixture<Logger>(frame.logger), frame.clock),
    clock: frame.clock,
  };
  const run = asFixture<CallRun<object, unknown>>({
    key,
    idempotencyKey: "k-1",
    frame: framed,
    parts,
    options: {
      target: "bank",
      operation: "transfer",
      request: { amount: 1 },
      timeout,
      ttl,
      maxPayloadSize: 65_536,
      onUnknown: overrides.onUnknown ?? "hold",
      send: overrides.send ?? (() => Promise.resolve({ ok: true })),
      isDefiniteFailure: overrides.isDefiniteFailure,
      reconcile: (lookup: unknown) => recovery.reconcile(lookup as never),
      notSent: recovery.notSent,
      isLookup: recovery.isLookup,
      ...(overrides.costPerCall === undefined ? {} : { costPerCall: overrides.costPerCall }),
    },
    answer: { isAnswered: false },
  });
  return {
    frame,
    key,
    framed,
    parts,
    run,
    reportedUsage,
    released,
    undone,
    reserved,
    hold,
    underWay,
  };
}

describe("outbound-call-ambiguity edges", () => {
  it("leftPending defaults isDefinite to false and sets exact detail message", async () => {
    const { frame, run } = await makeCallRun();
    leftPending(run, 1, new Error("reset"));

    expect(run.answer.unknown).toMatchObject({
      reason: "attempt.unknown",
      detail: "attempt 1 ended with an error of unknown outcome (Error)",
    });
    expect(frame.logger.entries.at(-1)?.message).toContain("threw an error of unknown outcome");

    const second = await makeCallRun();
    leftPending(second.run, 2, new RangeError("declined"), true);
    expect(second.run.answer.unknown).toBeUndefined();
    expect(second.frame.logger.entries.at(-1)?.message).toContain("was not carried out");
  });

  it("failedOrPending sets exact detail when a definite failure follows an earlier unknown attempt", async () => {
    const { run } = await makeCallRun({ isDefiniteFailure: () => true });
    const error = await failedOrPending(
      run,
      { attempt: 2, owner: "owner-2", isEarlierUnknown: true },
      new RangeError("declined"),
    );

    expect(error).toMatchObject({
      reason: "earlier-attempt.unknown",
      detail: "attempt 2 was not carried out, which says nothing of the earlier one",
    });
  });

  it("failedOrPending reports failedAfterSettlement when markFailed loses to an operator settlement", async () => {
    const { frame, run } = await makeCallRun({ isDefiniteFailure: () => true });
    vi.spyOn(frame.store, "markFailed").mockResolvedValueOnce(false);
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(
      asFixture<OutboundCallRecord>({
        tenantId: "default",
        rootExecutionId: "exec-1",
        executionId: "exec-1",
        name: "charge",
        target: "bank",
        operation: "transfer",
        idempotencyKey: "k-1",
        status: OutboundCallStatus.Completed,
        attempt: 2,
        attemptOwner: "owner-2",
        settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00.000Z" },
      }),
    );

    const end = await failedOrPending(
      run,
      { attempt: 2, owner: "owner-2", isEarlierUnknown: false },
      new RangeError("declined"),
    );

    expect(end).toBeUndefined();
    expect(frame.reports.map((report) => report.outcome)).toContain(
      OutboundCallEventOutcome.AnsweredAfterSettlement,
    );
  });

  it("failedOrPending records declined effect and releases reserved cost on definite failure", async () => {
    const { frame, run, released, framed } = await makeCallRun({
      isBusinessKey: true,
      isDefiniteFailure: () => true,
    });
    vi.spyOn(frame.store, "markFailed").mockResolvedValueOnce(true);

    const end = await failedOrPending(
      run,
      { attempt: 1, owner: mintedOwner(run.key.origin), isEarlierUnknown: false },
      new RangeError("declined"),
    );

    expect(end).toBeUndefined();
    expect(released).toEqual(["k-1"]);
    expect(run.answer.declined).toBeDefined();
    expect(keyedEffectsOf(framed.step).some((effect) => effect.isDeclined === true)).toBe(true);
  });
});

describe("outbound-call-attempt edges", () => {
  it("lateAnswerOf notifies failedAfterSettlement only for definite failures after timeout", async () => {
    const runLate = async (isDefinite: boolean) => {
      // the other system answers when the test says so: always after the call's timeout
      let refuse = (): void => undefined;
      const { frame, run } = await makeCallRun({
        timeout: seconds(1),
        isDefiniteFailure: () => isDefinite,
        send: () =>
          new Promise((_, reject) => {
            refuse = () => {
              reject(new RangeError("late refusal"));
            };
          }),
      });
      vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValue(
        asFixture<OutboundCallRecord>({
          tenantId: "default",
          rootExecutionId: "exec-1",
          executionId: "exec-1",
          name: "charge",
          target: "bank",
          operation: "transfer",
          idempotencyKey: "k-1",
          status: OutboundCallStatus.Completed,
          attempt: 1,
          attemptOwner: "owner-1",
          settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00.000Z" },
        }),
      );
      const pending = rejectionOf(
        sendNow(run, { attempt: 1, owner: "owner-1", isEarlierUnknown: false }),
      );
      await Promise.resolve();
      await frame.clock.advance(seconds(2));
      await pending;
      refuse();
      await run.answer.lateTail;
      return frame;
    };

    const definite = await runLate(true);
    expect(definite.reports.map((report) => report.outcome)).toContain(
      OutboundCallEventOutcome.AnsweredAfterSettlement,
    );

    const indefinite = await runLate(false);
    expect(indefinite.reports.map((report) => report.outcome)).not.toContain(
      OutboundCallEventOutcome.AnsweredAfterSettlement,
    );
  });

  it("sendNow marks mayBeCarriedOut before renewNow when isEarlierUnknown is true", async () => {
    const { run, underWay } = await makeCallRun();
    const renewError = new Error("lease renew failed");
    const lease = run.frame.execution.lease;
    if (lease === undefined) throw new Error("expected lease");
    vi.spyOn(lease, "renewNow").mockRejectedValueOnce(renewError);

    await expect(
      sendNow(run, { attempt: 2, owner: "owner-2", isEarlierUnknown: true }),
    ).rejects.toBe(renewError);
    expect(run.answer.sentAs).toBe("k-1");
    expect(underWay.has(stepIdentityOf(run.key))).toBe(true);
  });

  it("sendNow checks assertStepNotHeld after renewNow before calling send", async () => {
    const send = vi.fn().mockResolvedValue({ ok: true });
    const { run, hold } = await makeCallRun({ send });
    const holdError = new Error("step held");
    const lease = run.frame.execution.lease;
    if (lease === undefined) throw new Error("expected lease");
    vi.spyOn(lease, "renewNow").mockImplementationOnce(() => {
      hold.error = holdError;
      return Promise.resolve();
    });

    await expect(
      runInFrame(run.frame, () =>
        sendNow(run, { attempt: 1, owner: "owner-1", isEarlierUnknown: false }),
      ),
    ).rejects.toBe(holdError);
    expect(send).not.toHaveBeenCalled();
  });

  it("sendNow books declared price before returning on success", async () => {
    const { frame, run, reportedUsage, released } = await makeCallRun();
    vi.spyOn(frame.store, "markCompleted").mockResolvedValueOnce(true);

    await sendNow(run, { attempt: 1, owner: "owner-1", isEarlierUnknown: false }, COST);

    expect(reportedUsage).toHaveLength(1);
    expect(released).toEqual(["k-1"]);
  });
});

describe("outbound-call-protocol edges", () => {
  it("omits cost property when unpriced, writes ttl: null for Ttl.Forever, and releases cost only when saveIfAbsent fails", async () => {
    const unpriced = await makeCallRun({ ttl: Ttl.Forever });
    const saveSpy = vi.spyOn(unpriced.frame.store, "saveIfAbsent");
    await runInFrame(unpriced.framed, () =>
      sendOutboundCall(unpriced.parts, unpriced.key, unpriced.run.options),
    );
    const intent = saveSpy.mock.calls[0]?.[1];
    expect(intent).toMatchObject({ ttl: null });
    expect("cost" in (intent ?? {})).toBe(false);

    // finite ttl is stored as-is (not nulled)
    const finite = await makeCallRun({ ttl: hours(2) });
    const finiteSaveSpy = vi.spyOn(finite.frame.store, "saveIfAbsent");
    await runInFrame(finite.framed, () =>
      sendOutboundCall(finite.parts, finite.key, finite.run.options),
    );
    expect(finiteSaveSpy.mock.calls[0]?.[1]).toMatchObject({ ttl: hours(2) });

    // saveIfAbsent throws -> finally releases cost
    const failedSave = await makeCallRun({ costPerCall: usd(0.5) });
    vi.spyOn(failedSave.frame.store, "saveIfAbsent").mockRejectedValueOnce(new Error("db down"));
    await expect(
      runInFrame(failedSave.framed, () =>
        sendOutboundCall(failedSave.parts, failedSave.key, failedSave.run.options),
      ),
    ).rejects.toThrow("db down");
    expect(failedSave.undone).toEqual(failedSave.reserved.map(({ id }) => id));
    expect(failedSave.undone).toHaveLength(1);
    expect(failedSave.released).toEqual([]);

    // saveIfAbsent returns false for non-compensation -> throws InFlight immediately
    const collided = await makeCallRun({ isCompensation: false });
    vi.spyOn(collided.frame.store, "saveIfAbsent").mockResolvedValueOnce(false);
    await expect(
      runInFrame(collided.framed, () =>
        sendOutboundCall(collided.parts, collided.key, collided.run.options),
      ),
    ).rejects.toBeInstanceOf(OutboundCallError.InFlight);

    // saveIfAbsent succeeds then send throws unknown -> finally does NOT release cost
    const unknownSend = await makeCallRun({
      costPerCall: usd(0.5),
      send: () => Promise.reject(new Error("reset")),
    });
    await expect(
      runInFrame(unknownSend.framed, () =>
        sendOutboundCall(unknownSend.parts, unknownSend.key, unknownSend.run.options),
      ),
    ).rejects.toThrow("may have been carried out");
    expect(unknownSend.released).toEqual([]);
    expect(unknownSend.undone).toEqual([]);
  });

  it("returns undefined on saveIfAbsent collision for compensations and retries past MAX_READS instead of throwing InFlight", async () => {
    const comp = await makeCallRun({ isCompensation: true });
    const realSleep = comp.parts.clock.sleep.bind(comp.parts.clock);
    const sleepSpy = vi
      .spyOn(comp.parts.clock, "sleep")
      .mockImplementation((ms, signal) =>
        ms === seconds(15) ? realSleep(ms, signal) : Promise.resolve(),
      );
    const realSave = comp.frame.store.saveIfAbsent.bind(comp.frame.store);
    let calls = 0;
    vi.spyOn(comp.frame.store, "saveIfAbsent").mockImplementation((k, intent) => {
      calls += 1;
      return calls > 4 ? realSave(k, intent) : Promise.resolve(false);
    });
    vi.spyOn(comp.frame.store, "findByKey").mockResolvedValue(undefined);

    const outcome = await runInFrame(comp.framed, () =>
      sendOutboundCall(comp.parts, comp.key, comp.run.options),
    );
    expect(outcome.status).toBe("sent");
    expect(calls).toBe(5);
    expect(sleepSpy.mock.calls.filter(([ms]) => ms === seconds(1))).toHaveLength(4);
  });

  it("throws InFlight after MAX_READS retries for non-compensation calls without sleeping for a holder", async () => {
    const regular = await makeCallRun({ isCompensation: false });
    const regularKey = await runInFrame(regular.framed, () =>
      Promise.resolve(keyedByRequest(regular.key, regular.run.options.request)),
    );
    const failed = asFixture<OutboundCallRecord>({
      tenantId: "default",
      rootExecutionId: "exec-1",
      executionId: "exec-1",
      name: "charge",
      target: "bank",
      operation: "transfer",
      idempotencyKey: "k-1",
      fingerprint: regularKey.fingerprint,
      status: OutboundCallStatus.Failed,
      attempt: 1,
      attemptOwner: "owner-1",
      leaseExecutionId: "exec-1",
      token: 1,
    });
    const realSleep = regular.parts.clock.sleep.bind(regular.parts.clock);
    const sleepSpy = vi
      .spyOn(regular.parts.clock, "sleep")
      .mockImplementation((ms, signal) =>
        ms === seconds(15) ? realSleep(ms, signal) : Promise.resolve(),
      );
    vi.spyOn(regular.frame.store, "findByKey").mockResolvedValue(failed);
    const markSpy = vi.spyOn(regular.frame.store, "markPending").mockResolvedValue(false);

    await expect(
      runInFrame(regular.framed, () =>
        sendOutboundCall(regular.parts, regular.key, regular.run.options),
      ),
    ).rejects.toBeInstanceOf(OutboundCallError.InFlight);
    expect(markSpy).toHaveBeenCalledTimes(3);
    expect(sleepSpy.mock.calls.filter(([ms]) => ms === seconds(1))).toHaveLength(0);
  });

  it("asserts not undone before sending and handles KeyReplay resend maker & ttl", async () => {
    const undone = await makeCallRun({ isBusinessKey: true });
    vi.spyOn(undone.frame.store, "findByKey").mockResolvedValueOnce(
      asFixture<OutboundCallRecord>({
        tenantId: "default",
        rootExecutionId: "exec-1",
        executionId: "exec-1",
        name: "charge",
        target: "bank",
        operation: "transfer",
        idempotencyKey: "k-1",
        status: OutboundCallStatus.Completed,
        attempt: 1,
        attemptOwner: "owner-1",
        undoState: EffectUndoState.Begun,
      }),
    );
    await expect(
      runInFrame(undone.framed, () =>
        sendOutboundCall(undone.parts, undone.key, undone.run.options),
      ),
    ).rejects.toMatchObject({ code: "idempotency.effect-undone" });

    // KeyReplay resend of another execution's pending intent clears maker and passes ttl: null for Forever
    const replay = await makeCallRun({
      isBusinessKey: true,
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.replayWithin(hours(24)),
    });
    const replayKey = keyedByRequest(replay.key, replay.run.options.request);
    vi.spyOn(replay.frame.store, "findByKey").mockResolvedValueOnce(
      asFixture<OutboundCallRecord>({
        tenantId: "default",
        rootExecutionId: "exec-1",
        executionId: "other-exec",
        name: "charge",
        target: "bank",
        operation: "transfer",
        idempotencyKey: "k-1",
        fingerprint: replayKey.fingerprint,
        status: OutboundCallStatus.Pending,
        attempt: 1,
        attemptOwner: mintedOwner(undefined),
        firstAttemptStartedAt: replay.frame.clock.now().toISOString(),
        readAt: replay.frame.clock.now().toISOString(),
        leaseExecutionId: "other-exec",
        token: 1,
      }),
    );
    const markSpy = vi.spyOn(replay.frame.store, "markPending").mockResolvedValueOnce(true);
    vi.spyOn(replay.frame.store, "markCompleted").mockResolvedValueOnce(true);

    await runInFrame(replay.framed, () =>
      sendOutboundCall(replay.parts, replay.key, replay.run.options),
    );
    expect(markSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ttl: null, timeout: seconds(15) }),
    );
    expect(effectsOfStep(replay.framed.step)).toMatchObject([{ maker: EffectMaker.Unknown }]);

    // KeyReplay resend of own execution's pending intent keeps maker and passes finite ttl
    const ownReplay = await makeCallRun({
      isBusinessKey: true,
      ttl: hours(48),
      recovery: OutboundRecovery.replayWithin(hours(24)),
    });
    const ownKey = await runInFrame(ownReplay.framed, () =>
      Promise.resolve(keyedByRequest(ownReplay.key, ownReplay.run.options.request)),
    );
    vi.spyOn(ownReplay.frame.store, "findByKey").mockResolvedValueOnce(
      asFixture<OutboundCallRecord>({
        tenantId: "default",
        rootExecutionId: "exec-1",
        executionId: "test-execution",
        name: "charge",
        target: "bank",
        operation: "transfer",
        idempotencyKey: "k-1",
        fingerprint: ownKey.fingerprint,
        status: OutboundCallStatus.Pending,
        attempt: 1,
        attemptOwner: mintedOwner(ownReplay.key.origin),
        firstAttemptStartedAt: ownReplay.frame.clock.now().toISOString(),
        readAt: ownReplay.frame.clock.now().toISOString(),
        leaseExecutionId: "test-execution",
        token: 1,
      }),
    );
    const ownMarkSpy = vi.spyOn(ownReplay.frame.store, "markPending").mockResolvedValueOnce(true);
    vi.spyOn(ownReplay.frame.store, "markCompleted").mockResolvedValueOnce(true);

    await runInFrame(ownReplay.framed, () =>
      sendOutboundCall(ownReplay.parts, ownReplay.key, ownReplay.run.options),
    );
    expect(ownMarkSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ttl: hours(48), timeout: seconds(15) }),
    );
    expect(effectsOfStep(ownReplay.framed.step)).toMatchObject([{ maker: EffectMaker.Own }]);
  });

  it("retries without reconciling when a compensation call is Live (checkedCall returns Live)", async () => {
    const reconcile = vi.fn(() => Promise.resolve(Reconciliation.unknown("must not reconcile")));
    const live = await makeCallRun({ isCompensation: true, reconcile });
    const liveKey = await runInFrame(live.framed, () =>
      Promise.resolve(keyedByRequest(live.key, live.run.options.request)),
    );
    const found = asFixture<OutboundCallRecord>({
      tenantId: "default",
      rootExecutionId: "exec-1",
      executionId: "exec-1",
      name: "charge",
      target: "bank",
      operation: "transfer",
      idempotencyKey: "k-1",
      fingerprint: liveKey.fingerprint,
      status: OutboundCallStatus.Pending,
      attempt: 1,
      attemptOwner: "other-owner",
      leaseExecutionId: "other-exec",
      token: 1,
    });
    const realSleep = live.parts.clock.sleep.bind(live.parts.clock);
    const sleepSpy = vi
      .spyOn(live.parts.clock, "sleep")
      .mockImplementation((ms, signal) =>
        ms === seconds(15) ? realSleep(ms, signal) : Promise.resolve(),
      );
    vi.spyOn(live.frame.store, "findByKey")
      .mockResolvedValueOnce(found)
      .mockResolvedValueOnce(undefined);
    live.parts.owners.add("other-owner");

    const outcome = await runInFrame(live.framed, () =>
      sendOutboundCall(live.parts, live.key, live.run.options),
    );
    expect(outcome.status).toBe("sent");
    expect(reconcile).not.toHaveBeenCalled();
    expect(sleepSpy.mock.calls.filter(([ms]) => ms === seconds(1))).toHaveLength(1);
  });
});

describe("outbound-call-reconcile edges", () => {
  it("calls failedAfterSettlement only when resend returns undefined", async () => {
    const found = asFixture<OutboundCallRecord>({
      tenantId: "default",
      rootExecutionId: "exec-1",
      executionId: "exec-1",
      name: "charge",
      target: "bank",
      operation: "transfer",
      idempotencyKey: "k-1",
      status: OutboundCallStatus.Pending,
      attempt: 1,
      attemptOwner: "owner-1",
      settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00.000Z" },
    });

    const missed = await makeCallRun({
      reconcile: () => Promise.resolve(Reconciliation.notExecuted()),
    });
    vi.spyOn(missed.frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(found);
    expect(
      await reconciled(
        { run: missed.run, request: "{}" },
        found,
        missed.frame.clock.monotonicNow(),
        () => Promise.resolve(undefined),
      ),
    ).toBeUndefined();
    expect(missed.frame.reports.map((report) => report.outcome)).toContain(
      OutboundCallEventOutcome.AnsweredAfterSettlement,
    );

    const sent = await makeCallRun({
      reconcile: () => Promise.resolve(Reconciliation.notExecuted()),
    });
    const findSpy = vi.spyOn(sent.frame.store, "findByTenantIdAndIdempotencyKey");
    await reconciled({ run: sent.run, request: "{}" }, found, sent.frame.clock.monotonicNow(), () =>
      Promise.resolve({
        status: OutboundCallSendStatus.Sent,
        result: { ok: true },
        idempotencyKey: "k-1",
        attempt: 2,
      }),
    );
    expect(findSpy).not.toHaveBeenCalled();
  });

  it("records madeAsFound, calls mayBeCarriedOut, handles failed reliance, and books cost on Completed", async () => {
    const found = asFixture<OutboundCallRecord>({
      tenantId: "default",
      rootExecutionId: "exec-1",
      executionId: "other-exec",
      name: "charge",
      target: "bank",
      operation: "transfer",
      idempotencyKey: "k-1",
      status: OutboundCallStatus.Pending,
      attempt: 1,
      attemptOwner: mintedOwner(undefined),
      cost: COST,
    });

    // Reliance fails -> returns undefined without booking cost
    const unRelied = await makeCallRun({
      isBusinessKey: true,
      reconcile: () => Promise.resolve(Reconciliation.completed({ ok: true })),
    });
    vi.spyOn(unRelied.frame.store, "markCompleted").mockResolvedValueOnce(true);
    unRelied.run.parts.repository.relyOn = vi
      .fn()
      .mockResolvedValueOnce(asFixture({ reliance: "missing" }));
    expect(
      await reconciled(
        { run: unRelied.run, request: "{}" },
        found,
        unRelied.frame.clock.monotonicNow(),
        () => Promise.resolve(undefined),
      ),
    ).toBeUndefined();
    expect(unRelied.reportedUsage).toEqual([]);
    expect(unRelied.underWay.has(stepIdentityOf(unRelied.key))).toBe(true);

    // Completed with cost -> books price before returning
    const booked = await makeCallRun({
      reconcile: () => Promise.resolve(Reconciliation.completed({ ok: true })),
    });
    vi.spyOn(booked.frame.store, "markCompleted").mockResolvedValueOnce(true);
    booked.run.parts.repository.relyOn = vi.fn().mockResolvedValueOnce(
      asFixture({
        reliance: "relied",
        record: { ...found, status: OutboundCallStatus.Completed },
      }),
    );
    const outcome = await reconciled(
      { run: booked.run, request: "{}" },
      found,
      booked.frame.clock.monotonicNow(),
      () => Promise.resolve(undefined),
    );
    expect(outcome?.status).toBe("reconciled");
    expect(booked.reportedUsage).toHaveLength(1);
    expect(booked.released).toEqual(["k-1"]);
    expect(effectsOfStep(booked.framed.step)).toMatchObject([
      { maker: EffectMaker.Other, executionId: "other-exec" },
    ]);
  });
});
