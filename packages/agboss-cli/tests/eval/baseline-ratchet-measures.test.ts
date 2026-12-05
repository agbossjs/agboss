/**
 * #864, #1467: what the ratchet says and where it draws the line — the words, the weights of a case by its runs, the
 * anchor a case is held to, the edge of the noise floor and of the retry rate.
 */
import { describe, expect, it } from "vitest";
import { anchorAfter, ratchetOf } from "../../src/eval/baseline-ratchet.js";
import { caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";

const FLOOR = { cost: 0.5, tokens: 0.25, latency: 0.1 };
const run = (
  stored: ReturnType<typeof sectionOf> | undefined,
  candidate: ReturnType<typeof sectionOf>,
) => ratchetOf(stored, candidate, { floor: FLOOR, waivers: [] });
const one = (id: string, executed: number, metrics: Parameters<typeof metricsOf>[0]) =>
  caseOf(id, { executed, planned: executed, passed: executed, metrics: metricsOf(metrics) });

describe("the continuous metrics", () => {
  it("say what the common cases total, the floor in whole percent and the anchor they are held to", () => {
    const stored = sectionOf([one("a", 1, { usd: 2 })]);
    const worse = sectionOf([one("a", 1, { usd: 3.5 })]);

    expect(run(stored, worse).findings).toEqual([
      {
        metric: "cost",
        message:
          "cost is 3.500 over the common cases, past the 50% noise floor over the anchor's 2.000",
      },
    ]);
  });

  it("weigh a case's metric by the runs it executed", () => {
    // 3 runs at 1 usd and 1 run at 5 usd: 8 in all. A mean of the cases (not weighted by runs) would be 3.
    const stored = sectionOf([one("a", 3, { usd: 1 }), one("b", 1, { usd: 5 })]);
    const same = sectionOf([one("a", 3, { usd: 1 }), one("b", 1, { usd: 5 })]);
    const within = sectionOf([one("a", 3, { usd: 1 }), one("b", 1, { usd: 5 })]);

    expect(run(stored, same).findings).toEqual([]);
    // a at 1.5 x 3 runs = 4.5 plus b at 5 = 9.5 <= 8 * 1.5 = 12: allowed; b at 8 = 12.5 > 12: a finding
    expect(
      run(stored, sectionOf([one("a", 3, { usd: 1.5 }), one("b", 1, { usd: 5 })])).findings,
    ).toEqual([]);
    expect(
      run(stored, sectionOf([one("a", 3, { usd: 1.5 }), one("b", 1, { usd: 8 })])).findings,
    ).toHaveLength(1);
    expect(run(stored, within).findings).toEqual([]);
  });

  it("allow exactly the noise floor over the anchor, and refuse what is past it", () => {
    const stored = sectionOf([one("a", 1, { usd: 2 })]);

    expect(run(stored, sectionOf([one("a", 1, { usd: 3 })])).findings).toEqual([]);
    expect(run(stored, sectionOf([one("a", 1, { usd: 3.0000001 })])).findings).toHaveLength(1);
    expect(run(stored, sectionOf([one("a", 1, { usd: 3 + 1e-9 })])).findings).toEqual([]);
  });

  it("have nothing to be worse than when the anchor holds no spend at all", () => {
    const stored = sectionOf([one("a", 1, { usd: 0 })]);

    expect(run(stored, sectionOf([one("a", 1, { usd: 9 })])).findings).toEqual([]);
  });

  it("hold a case the anchor lacks to what the baseline held of it", () => {
    const stored = sectionOf([one("a", 1, { usd: 2 })], { anchor: {} });

    expect(run(stored, sectionOf([one("a", 1, { usd: 3 })])).findings).toEqual([]);
    expect(run(stored, sectionOf([one("a", 1, { usd: 4 })])).findings.map((f) => f.metric)).toEqual(
      ["cost"],
    );
  });

  it("read tokens and latency by the same rule", () => {
    const stored = sectionOf([one("a", 1, { tokens: 100, latencyMs: 1000 })]);
    const worse = sectionOf([one("a", 1, { tokens: 126, latencyMs: 1101 })]);

    expect(run(stored, worse).findings.map((f) => f.metric)).toEqual(["tokens", "latency"]);
  });
});

describe("the retry rate", () => {
  it("is the retried share of the runs, in percent with one decimal, and may not grow", () => {
    const stored = sectionOf([one("a", 4, { retryRate: 0 })]);
    const worse = sectionOf([one("a", 4, { retryRate: 0.5 })]);

    expect(run(stored, worse).findings).toEqual([
      { metric: "retry-rate", message: "50.0% of the runs retried, 0.0% in the baseline" },
    ]);
  });

  it("is zero for cases that executed no run, and weighs each case by its runs", () => {
    const none = sectionOf([one("a", 0, { retryRate: 0.9 })]);
    const mixed = sectionOf([one("a", 3, { retryRate: 0 }), one("b", 1, { retryRate: 1 })]);

    expect(run(none, none).findings).toEqual([]);
    // 1 of 4 runs retried: 25%, not the 50% mean of the two cases
    expect(
      run(sectionOf([one("a", 3, { retryRate: 0 }), one("b", 1, { retryRate: 0 })]), mixed)
        .findings[0]?.message,
    ).toBe("25.0% of the runs retried, 0.0% in the baseline");
  });

  it("allows the same rate and a smaller one", () => {
    const stored = sectionOf([one("a", 4, { retryRate: 0.25 })]);

    expect(run(stored, stored).findings).toEqual([]);
    expect(run(stored, sectionOf([one("a", 4, { retryRate: 0.1 })])).findings).toEqual([]);
    expect(run(stored, sectionOf([one("a", 4, { retryRate: 0.25 + 1e-9 })])).findings).toEqual([]);
  });
});

describe("the anchor after a save", () => {
  it("keeps the stored anchor of a case, falls back on the candidate's, and holds none of a case nobody anchored", () => {
    const stored = sectionOf([caseOf("a")], { anchor: { a: metricsOf({ usd: 7 }) } });
    const candidate = sectionOf([caseOf("a"), caseOf("b"), caseOf("c")], {
      anchor: { b: metricsOf({ usd: 9 }) },
    });

    expect(anchorAfter(stored, candidate, [])).toStrictEqual({
      a: metricsOf({ usd: 7 }),
      b: metricsOf({ usd: 9 }),
    });
  });
});
