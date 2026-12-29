/**
 * #1843 — `BudgetMeter.bookOnce`: the price of a completed call found again. The ledger may hold it already, from another
 * pass or another execution: it is written once under its id, never counted beside the counter that holds it, and one the
 * ledger keeps no more is final.
 */
import { describe, expect, it, vi } from "vitest";
import { BudgetPeriod, BudgetScope } from "../../src/budgets/budget.js";
import { BudgetMeter, counterOf } from "../../src/budgets/execution-budgets.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { LedgerState } from "../../src/finops/ledger-mark.js";
import { serviceUsageOf } from "../../src/components/spend-recorder.js";
import type { UsageRecord } from "../../src/finops/usage.js";
import { InMemoryCostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { VirtualClock } from "../../src/testing/index.js";
import { usd } from "../../src/units/index.js";

const budget = {
  budget: { name: "tenant-daily" },
  scope: BudgetScope.Tenant,
  period: BudgetPeriod.Day,
  key: "t-1",
  maxSpend: 1,
};

const setup = () => {
  const clock = new VirtualClock();
  const ledger = new InMemoryCostLedgerRepository();
  const meterOf = () => new BudgetMeter([budget], ledger, clock, 0);
  const counters = [counterOf(budget, clock.now())];
  const price: UsageRecord = {
    ...serviceUsageOf({ service: "outbound:bank", cost: usd(0.6) }),
    ledgerKey: { id: "outbound:k-1:price", madeAt: clock.now() },
  };
  const spent = async () => (await ledger.findUsageByCounter(counters[0] as never)).spent;
  const marked = {
    ...price,
    ledger: { state: LedgerState.Written, ledgerId: "outbound:k-1:price", madeAt: clock.now() },
  };
  return { clock, ledger, meterOf, counters, price, spent, marked };
};

describe("#1843: BudgetMeter.bookOnce", () => {
  it("booked by another pass: marked, one entry, its room taken once, and no budget exhausted", async () => {
    const { meterOf, counters, price, spent, marked } = setup();
    const maker = meterOf();
    maker.tally([price]);
    await maker.settled();
    const meter = meterOf();
    await meter.refresh();
    const before = meter.remaining();

    expect(await meter.bookOnce(price, counters)).toEqual(marked);

    expect(before).toBeCloseTo(0.4, 9);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    expect(meter.exhausted.aborted).toBe(false);
    expect(await spent()).toBe(0.6);
  });

  it("lost between the call's end and its booking: written now, and counted", async () => {
    const { meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();

    await meter.bookOnce(price, counters);

    expect(await spent()).toBe(0.6);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("booked by this pass before, by a tally or at an earlier replay: the ledger is not asked again", async () => {
    const { ledger, meterOf, counters, price, marked } = setup();
    const meter = meterOf();
    await meter.refresh();
    meter.tally([price]);
    await meter.settled();
    const saveAll = vi.spyOn(ledger, "saveAll");

    expect(await meter.bookOnce(price, counters)).toEqual(marked);
    expect(await meter.bookOnce(price, counters)).toEqual(marked);

    expect(saveAll).not.toHaveBeenCalled();
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("it exhausts a budget for real: the pass is stopped as a tally stops it", async () => {
    const { meterOf, counters, price } = setup();
    const meter = meterOf();
    await meter.refresh();

    await meter.bookOnce({ ...price, costUsd: usd(1.5) }, counters);

    expect(meter.exhausted.aborted).toBe(true);
    expect(meter.exhausted.reason).toMatchObject({ code: "limit.budget" });
  });

  it("the ledger keeps its entry no more: final, nothing is left to write", async () => {
    const { ledger, meterOf, counters, price, marked } = setup();
    const meter = meterOf();
    await meter.refresh();
    const saveAll = vi.spyOn(ledger, "saveAll").mockRejectedValue(
      new StoreError.LedgerEntryExpired({
        ledgerIds: ["outbound:k-1:price"],
        prunedBefore: new Date(0),
      }),
    );

    expect(await meter.bookOnce(price, counters)).toEqual(marked);

    await meter.settled();
    await meter.refresh();
    expect(saveAll).toHaveBeenCalledOnce();
  });

  it("a write that fails is counted here and made again: once in the ledger, once in the pass", async () => {
    const { ledger, meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    await meter.bookOnce(price, counters);
    expect(await spent()).toBe(0);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);

    await meter.settled();
    expect(await spent()).toBe(0.6);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("a counter that cannot be read after the write: booked still, and counted by the visit's record", async () => {
    const { ledger, meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "findUsageByCounter").mockRejectedValueOnce(new Error("ledger down"));

    const kept = await meter.bookOnce(price, counters);
    expect(await spent()).toBe(0.6);

    await meter.record([kept]);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("a price with no counters goes to the execution's own; with no budgets at all it stays unbooked", async () => {
    const { clock, ledger, meterOf, price, spent } = setup();
    await meterOf().bookOnce(price, []);
    expect(await spent()).toBe(0.6);

    const saveAll = vi.spyOn(ledger, "saveAll");
    expect(await new BudgetMeter([], ledger, clock, 0).bookOnce(price, [])).toBe(price);
    expect(saveAll).not.toHaveBeenCalled();
  });

  it("a record that is twice in an agent's state is one spend", async () => {
    const { meterOf, marked } = setup();
    const meter = meterOf();
    await meter.refresh();

    expect(() => {
      meter.check([marked, marked], []);
    }).not.toThrow();
  });
});
