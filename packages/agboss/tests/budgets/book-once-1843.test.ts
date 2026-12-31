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
import { days, usd } from "../../src/units/index.js";

const KEY = "k-1";
const LEDGER_ID = "outbound:k-1:price";

const LEDGER_KEY = { id: LEDGER_ID, madeAt: new VirtualClock().now() };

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
    ledgerKey: { id: LEDGER_ID, madeAt: clock.now() },
  };
  const spent = async () => (await ledger.findUsageByCounter(counters[0] as never)).spent;
  const marked = {
    ...price,
    ledger: { state: LedgerState.Written, ledgerId: LEDGER_ID, madeAt: clock.now() },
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

    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);

    expect(before).toBeCloseTo(0.4, 9);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    expect(meter.exhausted.aborted).toBe(false);
    expect(await spent()).toBe(0.6);
  });

  it("lost between the call's end and its booking: written now, and counted", async () => {
    const { meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();

    await meter.bookOnce(price, counters, KEY);

    expect(await spent()).toBe(0.6);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("#1609: a price with no id of its own gets one of this pass, and is written and counted all the same", async () => {
    const { meterOf, counters, price, spent } = setup();
    const { ledgerKey: _none, ...unnamed } = price;
    const meter = meterOf();
    await meter.refresh();

    const kept = await meter.bookOnce(unnamed, counters, KEY);

    expect(kept.ledger).toMatchObject({ state: LedgerState.Written, ledgerId: expect.any(String) });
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

    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);
    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);

    expect(saveAll).not.toHaveBeenCalled();
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("it exhausts a budget for real: the pass is stopped as a tally stops it", async () => {
    const { meterOf, counters, price } = setup();
    const meter = meterOf();
    await meter.refresh();

    await meter.bookOnce({ ...price, costUsd: usd(1.5) }, counters, KEY);

    expect(meter.exhausted.aborted).toBe(true);
    expect(meter.exhausted.reason).toMatchObject({ code: "limit.budget" });
  });

  it("replayed twice: written once, the second time known as counted", async () => {
    const { ledger, meterOf, counters, price, marked } = setup();
    const meter = meterOf();
    await meter.refresh();
    const saveAll = vi.spyOn(ledger, "saveAll");

    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);
    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);

    expect(saveAll).toHaveBeenCalledOnce();
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("while its write fails nothing in flight is stopped, even at a limit others reached; once written, the pass is, at no step's path", async () => {
    const { ledger, meterOf, counters, price } = setup();
    const other = meterOf();
    other.tally([{ ...price, costUsd: usd(1), ledgerKey: { ...LEDGER_KEY, id: "other" } }]);
    await other.settled();
    const meter = meterOf();
    await meter.refresh();
    expect(meter.remaining()).toBe(0);
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    await meter.bookOnce(price, counters, KEY);
    expect(meter.exhausted.aborted).toBe(false);

    await meter.bookOnce(price, counters, KEY);
    expect(meter.exhausted.reason).toMatchObject({ code: "limit.budget", path: [] });
  });

  it("the ledger keeps its entry no more: final, nothing is left to write", async () => {
    const { ledger, meterOf, counters, price, marked } = setup();
    const meter = meterOf();
    await meter.refresh();
    const saveAll = vi.spyOn(ledger, "saveAll").mockRejectedValue(
      new StoreError.LedgerEntryExpired({
        ledgerIds: [LEDGER_ID],
        prunedBefore: new Date(0),
      }),
    );

    expect(await meter.bookOnce(price, counters, KEY)).toEqual(marked);

    await meter.settled();
    await meter.refresh();
    expect(saveAll).toHaveBeenCalledOnce();
  });

  it("a write that fails: owed, not counted, no budget exhausted by an entry the counter may hold; made again at the next read", async () => {
    const { ledger, meterOf, counters, price, spent } = setup();
    const maker = meterOf();
    maker.tally([price]);
    await maker.settled();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    await meter.bookOnce(price, counters, KEY);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    expect(meter.exhausted.aborted).toBe(false);

    await meter.settled();
    await meter.refresh();
    expect(await spent()).toBe(0.6);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    expect(meter.exhausted.aborted).toBe(false);
  });

  it("owed and never booked before: replayed again meanwhile, it is written once and counted once", async () => {
    const { ledger, meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    const kept = await meter.bookOnce(price, counters, KEY);
    expect(await spent()).toBe(0);
    await meter.bookOnce(price, counters, KEY);
    await meter.record([kept]);

    expect(await spent()).toBe(0.6);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("an owed one taken in from elsewhere is counted once", async () => {
    const { ledger, meterOf, counters, price } = setup();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    const kept = await meter.bookOnce(price, counters, KEY);
    await meter.takeRecordedElsewhere([kept]);

    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("made again a day later, it goes to the counters it was reserved in, never to today's", async () => {
    const { clock, ledger, meterOf, counters, price, spent } = setup();
    await clock.advance(days(1));
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    await meter.bookOnce(price, counters, KEY);
    await meter.settled();

    expect(await spent()).toBe(0.6);
    expect((await ledger.findUsageByCounter(counterOf(budget, clock.now()))).spent).toBe(0);
    expect(meter.remaining()).toBe(1);
  });

  it("made again when the ledger keeps its entry no more: final, the pass reads on", async () => {
    const { ledger, meterOf, counters, price } = setup();
    const meter = meterOf();
    await meter.refresh();
    const saveAll = vi
      .spyOn(ledger, "saveAll")
      .mockRejectedValueOnce(new Error("ledger down"))
      .mockRejectedValue(
        new StoreError.LedgerEntryExpired({ ledgerIds: [LEDGER_ID], prunedBefore: new Date(0) }),
      );

    await meter.bookOnce(price, counters, KEY);
    await meter.refresh();
    await meter.settled();
    await meter.refresh();

    expect(saveAll).toHaveBeenCalledTimes(2);
  });

  it("the call's reservation is held until its price is counted, then gone", async () => {
    const { ledger, meterOf, counters, price } = setup();
    const meter = meterOf();
    await meter.refresh();
    meter.reserve(KEY, 0.6, counters);
    vi.spyOn(ledger, "saveAll").mockRejectedValueOnce(new Error("ledger down"));

    await meter.bookOnce(price, counters, KEY);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    await meter.settled();
    expect(meter.remaining()).toBeCloseTo(0.4, 9);

    meter.reserve(KEY, 0.3, counters);
    await meter.bookOnce(price, counters, KEY);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
    expect(meter.exhausted.aborted).toBe(false);
  });

  it("a counter that cannot be read after the write: booked still, and counted by the visit's record", async () => {
    const { ledger, meterOf, counters, price, spent } = setup();
    const meter = meterOf();
    await meter.refresh();
    vi.spyOn(ledger, "findUsageByCounter").mockRejectedValueOnce(new Error("ledger down"));

    const kept = await meter.bookOnce(price, counters, KEY);
    expect(await spent()).toBe(0.6);

    await meter.record([kept]);
    expect(meter.remaining()).toBeCloseTo(0.4, 9);
  });

  it("a price with no counters goes to the execution's own; with no budgets at all it stays unbooked", async () => {
    const { clock, ledger, meterOf, price, spent } = setup();
    await meterOf().bookOnce(price, [], KEY);
    expect(await spent()).toBe(0.6);

    const saveAll = vi.spyOn(ledger, "saveAll");
    expect(await new BudgetMeter([], ledger, clock, 0).bookOnce(price, [], KEY)).toBe(price);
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
