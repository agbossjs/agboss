/**
 * #1843, #1609 (mutation shards `fencing-effects-*`): the declared price of an attempt after the first. It is reserved
 * before the attempt is claimed, kept only by the call whose claim it is, and booked once the attempt completed; and what
 * a store keeps of an attempt with no price of its own.
 */
import { describe, expect, it, vi } from "vitest";
import { claimedOf } from "../../src/infrastructure/outbound-call-changes.js";
import {
  OutboundCallStatus,
  type OutboundCallRecord,
} from "../../src/infrastructure/outbound-call.repository.js";
import { OutboundRecovery, Reconciliation } from "../../src/index.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { outboundFrame } from "../helpers/outbound-frame.js";

const REFUSED = new Error("card declined");

/** A priced call whose first attempt failed for certain, the budget's services recorded from its second one on. */
async function failedOnce() {
  const undo = vi.fn();
  const reserveBudget = vi.fn(() => undo);
  const reportUsage = vi.fn();
  const frame = outboundFrame({ services: { reserveBudget, reportUsage } });
  const { key } = await frame.keyIn("execution-1");
  const send = vi.fn((): Promise<{ ok: boolean }> => Promise.reject(REFUSED));
  const call = () =>
    frame.send(key, {
      target: "gateway",
      request: { amount: 1 },
      send,
      costPerCall: usd(0.5),
      isDefiniteFailure: (error: unknown) => error === REFUSED,
      recovery: OutboundRecovery.permanentLookup<{ ok: boolean }>(() =>
        Reconciliation.notExecuted(),
      ),
    });
  await expect(call()).rejects.toBe(REFUSED);
  for (const mock of [undo, reserveBudget, reportUsage, send]) mock.mockClear();
  send.mockResolvedValue({ ok: true });
  return { frame, call, undo, reserveBudget, reportUsage, send };
}

describe("#1843: the price of an attempt after the first", () => {
  it("is reserved, kept once the attempt is claimed, and booked when it completed", async () => {
    const { call, undo, reserveBudget, reportUsage, send } = await failedOnce();

    await call();

    expect(send).toHaveBeenCalledOnce();
    expect(reserveBudget).toHaveBeenCalledExactlyOnceWith(expect.any(String), 0.5, []);
    expect(undo).not.toHaveBeenCalled();
    expect(reportUsage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ costUsd: 0.5 }));
  });

  it("is given back by a call that lost the claim: only the attempt it then claims keeps one", async () => {
    const { frame, call, undo, reserveBudget, send } = await failedOnce();
    vi.spyOn(frame.store, "markPending").mockResolvedValueOnce(false);

    await call();

    expect(send).toHaveBeenCalledOnce();
    expect(reserveBudget).toHaveBeenCalledTimes(2);
    expect(undo).toHaveBeenCalledOnce();
  });

  it("is given back when the claim fails, and nothing is sent", async () => {
    const { frame, call, undo, send } = await failedOnce();
    const down = new Error("store down");
    vi.spyOn(frame.store, "markPending").mockRejectedValueOnce(down);

    await expect(call()).rejects.toBe(down);

    expect(send).not.toHaveBeenCalled();
    expect(undo).toHaveBeenCalledOnce();
  });
});

describe("#1843: the price a store keeps with a claim", () => {
  const cost = { usd: usd(0.5), ledgerId: "l-1", service: "outbound:gateway", counters: [] };
  const claimed = (before: object, claim: object) => {
    const state = { status: OutboundCallStatus.Failed, attempt: 1, attemptOwner: "a" };
    return claimedOf(
      asFixture<OutboundCallRecord>({ ...state, ...before }),
      state,
      asFixture<Parameters<typeof claimedOf>[2]>({ attempt: 2, attemptOwner: "b", ...claim }),
      new Date(0),
    );
  };

  it("is the claim's, else the one before; and no field at all when neither has one or the claim takes it away", () => {
    expect(claimed({}, { cost })).toMatchObject({ attempt: 2, cost });
    expect(claimed({ cost }, {})).toMatchObject({ attempt: 2, cost });
    for (const record of [claimed({}, {}), claimed({ cost }, { cost: null })]) {
      expect(record).toMatchObject({ attempt: 2 });
      expect(record).not.toHaveProperty("cost");
    }
  });
});
