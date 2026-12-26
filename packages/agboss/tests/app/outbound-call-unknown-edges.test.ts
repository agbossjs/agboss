/**
 * Targeted edge-case tests for `src/app/outbound-call-unknown.ts` (shard `fencing-effects-protocol`).
 */
import { describe, expect, it, vi } from "vitest";
import {
  mayBeCarriedOut,
  outcomeAfter,
  outcomeKnown,
  unsettledBy,
} from "../../src/app/outbound-call-unknown.js";
import type { CallRun } from "../../src/app/outbound-call-parts.js";
import {
  notExecutedError,
  resultNotStoredError,
  unreconciledError,
} from "../../src/app/outbound-call-errors.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { currentFrame } from "../../src/flow/context/frame.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { asFixture } from "../helpers/as-fixture.js";
import { outboundFrame } from "../helpers/outbound-frame.js";

async function makeUnknownRun(
  opts: {
    readonly onUnknown?: "hold" | "fail";
    readonly compensates?: string;
    readonly whole?: AbortSignal;
    readonly sentAs?: string;
    readonly unknown?: ReturnType<typeof unreconciledError>;
  } = {},
) {
  const frame = outboundFrame();
  const { key } = await frame.keyIn("exec-1");
  const realFrame = await frame.inFrame(key, () => Promise.resolve(currentFrame()));
  if (realFrame === undefined) throw new Error("expected frame");
  const hold: { error?: Error; unknown?: Map<string, unknown> } = {};
  const underWay = new Map<string, () => unknown>();
  const unknownOutbound = new Map<string, string>();
  const step = {
    ...realFrame.step,
    idempotencyKey: "step-key-1",
    ...(opts.compensates === undefined ? {} : { compensates: opts.compensates }),
  };
  const whole = opts.whole ?? new AbortController().signal;
  const run = asFixture<CallRun<object, unknown>>({
    key,
    idempotencyKey: "k-1",
    frame: { ...realFrame, step, whole, hold, underWay, unknownOutbound },
    parts: { repository: frame.store, clock: frame.clock },
    options: {
      target: "bank",
      operation: "transfer",
      onUnknown: opts.onUnknown ?? "hold",
      isLookup: true,
    },
    answer: {
      ...(opts.sentAs === undefined ? {} : { sentAs: opts.sentAs }),
      ...(opts.unknown === undefined ? {} : { unknown: opts.unknown }),
    },
  });
  return { frame, key, run, hold, underWay, unknownOutbound };
}

describe("outbound-call-unknown edges", () => {
  it("mayBeCarriedOut respects onUnknown fail and sets exact error message when held", async () => {
    const failing = await makeUnknownRun({ onUnknown: "fail" });
    mayBeCarriedOut(failing.run);
    expect(failing.run.answer.sentAs).toBe("k-1");
    expect(failing.underWay.size).toBe(0);

    const holding = await makeUnknownRun({ onUnknown: "hold" });
    mayBeCarriedOut(holding.run);
    const entry = holding.underWay.get(stepIdentityOf(holding.key));
    expect(entry?.()).toMatchObject({
      error: {
        cause: { message: `the step ended before outbound call "${holding.key.name}" did` },
      },
    });
  });

  it("outcomeAfter clears settled errors (NotExecuted and ResultNotStored) including unknownOutbound", async () => {
    const notExec = await makeUnknownRun();
    const id = stepIdentityOf(notExec.key);
    notExec.unknownOutbound.set(id, "k-1");
    outcomeAfter(
      notExec.run,
      notExecutedError({
        call: notExec.key.name,
        target: "bank",
        operation: "transfer",
        idempotencyKey: "k-1",
      }),
    );
    expect(notExec.unknownOutbound.size).toBe(0);

    const notStored = await makeUnknownRun();
    notStored.unknownOutbound.set(stepIdentityOf(notStored.key), "k-1");
    outcomeAfter(
      notStored.run,
      resultNotStoredError({
        call: notStored.key.name,
        target: "bank",
        operation: "transfer",
        reason: "outbound-call.settled-without-result",
      }),
    );
    expect(notStored.unknownOutbound.size).toBe(0);

    outcomeKnown(notExec.run);
    expect(notExec.run.answer.sentAs).toBeUndefined();
  });

  it("outcomeAfter records unknownOutbound for onUnknown: fail, uses answer.sentAs and answer.unknown, and sets undoOf", async () => {
    const failRun = await makeUnknownRun({ onUnknown: "fail", sentAs: "sent-key-9" });
    outcomeAfter(failRun.run, new Error("reset"));
    expect(failRun.unknownOutbound.get(stepIdentityOf(failRun.key))).toBe("sent-key-9");
    expect(failRun.hold.unknown).toBeUndefined();

    const preset = unreconciledError({
      call: "charge",
      target: "bank",
      operation: "transfer",
      idempotencyKey: "preset-key",
      reason: "attempt.unknown",
      detail: "preset detail",
    });
    const compRun = await makeUnknownRun({
      compensates: "action-1",
      unknown: preset,
    });
    outcomeAfter(compRun.run, new Error("reset"));
    const held = compRun.hold.unknown?.get(stepIdentityOf(compRun.key));
    expect(held).toMatchObject({
      callId: "preset-key",
      undoOf: "step-key-1",
      error: { detail: "preset detail" },
    });

    const sentRun = await makeUnknownRun({ sentAs: "sent-key-1" });
    outcomeAfter(sentRun.run, new TypeError("drop"));
    expect(sentRun.hold.unknown?.get(stepIdentityOf(sentRun.key))).toMatchObject({
      callId: "sent-key-1",
      error: {
        reason: "attempt.unknown",
        detail: "its end was not recorded (TypeError)",
      },
    });
  });

  it("outcomeAfter skips recording when execution is over (aborted, handedOver, or interrupt-fenced), unless cut by cancel", async () => {
    const aborted = new AbortController();
    aborted.abort(new Error("stop"));
    const overAborted = await makeUnknownRun({ whole: aborted.signal, sentAs: "k-1" });
    outcomeAfter(overAborted.run, new Error("reset"));
    expect(overAborted.unknownOutbound.size).toBe(0);
    expect(overAborted.hold.unknown).toBeUndefined();

    const overHanded = await makeUnknownRun({ sentAs: "k-1" });
    outcomeAfter(
      overHanded.run,
      new ExecutionError.Fenced({
        scopeKey: "default:exec-1",
        token: 1,
        observedToken: 2,
        tenantId: "default",
        leaseExecutionId: "exec-1",
      }),
    );
    expect(overHanded.unknownOutbound.size).toBe(0);
    expect(overHanded.hold.unknown).toBeUndefined();

    const overInterrupt = await makeUnknownRun({ sentAs: "k-1" });
    outcomeAfter(
      overInterrupt.run,
      new ExecutionError.CancelFenced({
        scopeKey: "default:exec-1",
        token: 1,
      }),
    );
    expect(overInterrupt.unknownOutbound.size).toBe(0);
    expect(overInterrupt.hold.unknown).toBeUndefined();

    // Cancelled whole signal is NOT treated as execution over -> still held
    const cancelled = new AbortController();
    cancelled.abort(new ExecutionCancelledError({ message: "cancelled" }));
    const overCancel = await makeUnknownRun({ whole: cancelled.signal, sentAs: "k-1" });
    outcomeAfter(overCancel.run, new Error("reset"));
    expect(overCancel.unknownOutbound.size).toBe(1);
    expect(overCancel.hold.unknown?.size).toBe(1);
  });

  it("unsettledBy returns undefined only when the row moved status or attemptOwner, and throws if missing/unchanged/unreadable", async () => {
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
    });
    const why = { reason: "reconcile.unknown" as const, detail: "still waiting" };

    // Read throws -> not moved on -> throws Unreconciled
    const errRead = await makeUnknownRun();
    vi.spyOn(errRead.frame.store, "findByKey").mockRejectedValueOnce(new Error("db down"));
    await expect(unsettledBy(errRead.run, found, why)).rejects.toMatchObject({
      reason: "reconcile.unknown",
    });

    // Missing -> throws Unreconciled
    const missing = await makeUnknownRun();
    vi.spyOn(missing.frame.store, "findByKey").mockResolvedValueOnce(undefined);
    await expect(unsettledBy(missing.run, found, why)).rejects.toMatchObject({
      reason: "reconcile.unknown",
    });

    // Unchanged -> throws Unreconciled
    const same = await makeUnknownRun();
    vi.spyOn(same.frame.store, "findByKey").mockResolvedValueOnce({ ...found });
    await expect(unsettledBy(same.run, found, why)).rejects.toMatchObject({
      reason: "reconcile.unknown",
    });

    // Status changed -> returns undefined
    const statusMoved = await makeUnknownRun();
    vi.spyOn(statusMoved.frame.store, "findByKey").mockResolvedValueOnce({
      ...found,
      status: OutboundCallStatus.Completed,
    });
    await expect(unsettledBy(statusMoved.run, found, why)).resolves.toBeUndefined();

    // Owner changed -> returns undefined
    const ownerMoved = await makeUnknownRun();
    vi.spyOn(ownerMoved.frame.store, "findByKey").mockResolvedValueOnce({
      ...found,
      attemptOwner: "owner-2",
    });
    await expect(unsettledBy(ownerMoved.run, found, why)).resolves.toBeUndefined();
  });
});
