/** #1664: when calls of unknown cost are an outage — three in a row, of one judge or of all, whatever a pair that asked no judge's model did in between. */
import { describe, expect, it } from "vitest";
import { SpendMeter } from "../../src/eval/run/spend-meter.js";
import { CostSource, type UsageRecord } from "../../src/finops/usage.js";
import { ScoreSpend } from "../../src/reflection/score-spend.js";
import { usd } from "../../src/units/index.js";

const paid = (caller: string): UsageRecord => ({
  ...{ caller, model: "m", provider: "p", inputTokens: 10, outputTokens: 2 },
  ...{ cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: usd(0.01), costSource: CostSource.Api },
});
const UNKNOWN = { judge: "tone", lostAttempts: 0, isUnknown: true, isTold: false };
const NOT_ASKED = { judge: "tone", lostAttempts: 0, isUnknown: false, isTold: false };
const TOLD = { judge: "tone", lostAttempts: 0, isUnknown: false, isTold: true };

describe("#1664: calls of unknown cost in a row", () => {
  it.each([
    ["a judge of code", []],
    ["a text a paid detector refused", [paid("pii:names")]],
  ])("%s in between does not end the row", (_what, spent) => {
    const spend = new ScoreSpend(new SpendMeter());
    spend.charge([], UNKNOWN);
    spend.charge([], UNKNOWN);
    spend.charge(spent, NOT_ASKED);
    expect(spend.isUnknown).toBe(false);

    spend.charge([], UNKNOWN);

    expect(spend.isUnknown).toBe(true);
  });

  it("a judge that told its cost ends it", () => {
    const spend = new ScoreSpend(new SpendMeter());
    spend.charge([], UNKNOWN);
    spend.charge([], UNKNOWN);
    spend.charge([paid("judge:tone")], TOLD);
    spend.charge([], UNKNOWN);

    expect(spend.isUnknown).toBe(false);
  });

  it("another judge that told its cost does not end the row of the one that fails", () => {
    const spend = new ScoreSpend(new SpendMeter());
    const other = { ...TOLD, judge: "calm" };
    spend.charge([], UNKNOWN);
    spend.charge([], other);
    spend.charge([], UNKNOWN);
    spend.charge([], other);
    expect(spend.isUnknown).toBe(false);

    spend.charge([], UNKNOWN);
    spend.charge([], other);

    expect(spend.isUnknown).toBe(true);
  });

  it("three judges that fail one after the other are an outage of what they share", () => {
    const spend = new ScoreSpend(new SpendMeter());
    spend.charge([], UNKNOWN);
    spend.charge([], { ...UNKNOWN, judge: "calm" });
    expect(spend.isUnknown).toBe(false);

    spend.charge([], { ...UNKNOWN, judge: "short" });

    expect(spend.isUnknown).toBe(true);
  });
});

describe("#1664: the lost call of a holder whose successor asks nobody", () => {
  it.each([
    ["the run is gone or its text was refused for nothing", []],
    ["a paid detector refused the text for less", [{ ...paid("pii:names"), costUsd: usd(0.002) }]],
  ])("counts as the dearest call so far: %s", (_what, spent) => {
    const meter = new SpendMeter();
    const spend = new ScoreSpend(meter);
    spend.charge([paid("judge:tone")], TOLD);

    const { booked } = spend.charge(spent, { ...NOT_ASKED, lostAttempts: 2 });

    const own = spent.length === 0 ? 0 : 0.002;
    expect(meter.report().spentUsd).toBeCloseTo(0.03 + own, 10);
    expect(booked).toMatchObject({ estimatedJudgeCalls: 2, estimatedJudgeSpendMicros: 20_000 });
  });
});
