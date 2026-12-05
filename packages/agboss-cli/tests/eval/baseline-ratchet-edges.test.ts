/**
 * #864, #1467: the edges of the ratchet the other tests leave: the words of a flapping case, a case that kept no metrics,
 * the anchor of a case the section has none for (each case its own), and the retry rate against a baseline that ran nothing.
 */
import { describe, expect, it } from "vitest";
import { ratchetOf } from "../../src/eval/baseline-ratchet.js";
import { caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";

const FLOOR = { cost: 0.5, tokens: 0.25, latency: 0.1 };
const run = (
  stored: ReturnType<typeof sectionOf> | undefined,
  candidate: ReturnType<typeof sectionOf>,
) => ratchetOf(stored, candidate, { floor: FLOOR, waivers: [] });
const one = (id: string, executed: number, metrics: Parameters<typeof metricsOf>[0]) =>
  caseOf(id, { executed, planned: executed, passed: executed, metrics: metricsOf(metrics) });

describe("the ratchet's edges", () => {
  it("says of a case that was stable and flaps that it was stable in the baseline and flaps now", () => {
    expect(
      run(sectionOf([caseOf("a")]), sectionOf([caseOf("a", { flaky: true })])).findings,
    ).toEqual([{ metric: "flaky", message: "a was stable in the baseline and flaps now" }]);
  });

  it("weighs no metric for a case that kept none, and compares the others", () => {
    const bare = caseOf("bare", { metrics: undefined });
    const stored = sectionOf([one("a", 1, { usd: 2 }), bare]);

    expect(run(stored, sectionOf([one("a", 1, { usd: 2 }), bare])).findings).toEqual([]);
    expect(run(stored, sectionOf([one("a", 1, { usd: 4 }), bare])).findings).toMatchObject([
      { metric: "cost" },
    ]);
  });

  it("holds each case with no anchor to what the baseline holds of that case, not of the first one", () => {
    const stored = sectionOf([one("a", 1, { usd: 1 }), one("b", 1, { usd: 10 })], { anchor: {} });

    // anchor 11 → limit 16.5 at a 50% floor; 1 + 14 = 15 is within, though b alone is 14 against the first case's 1
    expect(
      run(stored, sectionOf([one("a", 1, { usd: 1 }), one("b", 1, { usd: 14 })])).findings,
    ).toEqual([]);
    expect(
      run(stored, sectionOf([one("a", 1, { usd: 1 }), one("b", 1, { usd: 16 })])).findings,
    ).toMatchObject([{ metric: "cost" }]);
  });
});

describe("the retry rate's words and its baseline", () => {
  it("names both rates: the baseline's own, not the candidate's divided", () => {
    const stored = sectionOf([one("a", 4, { retryRate: 0.25 })]);
    const worse = sectionOf([one("a", 4, { retryRate: 0.5 })]);

    expect(run(stored, worse).findings).toEqual([
      { metric: "retry-rate", message: "50.0% of the runs retried, 25.0% in the baseline" },
    ]);
  });

  it("is a worsening against a baseline case that ran nothing: its rate is zero", () => {
    const stored = sectionOf([one("a", 0, { retryRate: 0 })]);
    const worse = sectionOf([one("a", 2, { retryRate: 1 })]);

    expect(run(stored, worse).findings).toEqual([
      { metric: "retry-rate", message: "100.0% of the runs retried, 0.0% in the baseline" },
    ]);
  });
});
