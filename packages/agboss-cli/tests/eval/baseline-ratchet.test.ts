/**
 * #864 (#1453 decisions 40, 59): what an unsigned `--save-baseline` may change — nothing worse on a discrete
 * metric, the noise floor over the anchor on a continuous one, a signed waiver for anything past it.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_RATCHET_NOISE_FLOOR } from "@agboss/core/eval";
import { anchorAfter, ratchetOf, type ActiveWaiver } from "../../src/eval/baseline-ratchet.js";
import { caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";

const FLOOR = { ...DEFAULT_RATCHET_NOISE_FLOOR };
const check = (
  stored: ReturnType<typeof sectionOf> | undefined,
  candidate: ReturnType<typeof sectionOf>,
  waivers: readonly ActiveWaiver[] = [],
) => ratchetOf(stored, candidate, { floor: FLOOR, waivers });

const waiver = (metric: string, was = 1): ActiveWaiver => ({
  recordId: "r-1",
  expiresAt: "2030-01-01T00:00:00.000Z",
  preLooseningMetric: { [metric]: was },
});

describe("#864: the ratchet", () => {
  it("a first save has nothing to be worse than", () => {
    expect(check(undefined, sectionOf([caseOf("a")]))).toEqual({ findings: [], used: [] });
  });

  it("a baseline that is the same or better passes unsigned", () => {
    const stored = sectionOf([caseOf("a"), caseOf("b", { passHatK: false, passed: 0, failed: 2 })]);
    const better = sectionOf([
      caseOf("a", { metrics: metricsOf({ usd: 0.5, tokens: 50, latencyMs: 500 }) }),
      caseOf("b"),
    ]);

    expect(check(stored, better).findings).toEqual([]);
    expect(check(stored, stored).findings).toEqual([]);
  });

  it("a case that held pass^k and does not is a worsening, whatever the noise floor", () => {
    const stored = sectionOf([caseOf("a")]);
    const worse = sectionOf([caseOf("a", { passHatK: false, passed: 1, failed: 1 })]);

    expect(check(stored, worse).findings).toEqual([
      { metric: "pass-rate", message: "a passed every run in the baseline and does not now" },
    ]);
  });

  it("a case that was stable and flaps is a worsening", () => {
    const worse = sectionOf([caseOf("a", { flaky: true })]);

    expect(check(sectionOf([caseOf("a")]), worse).findings.map((one) => one.metric)).toEqual([
      "flaky",
    ]);
  });

  it("a changed case is another case, and a new one is no worsening", () => {
    const stored = sectionOf([caseOf("a")]);
    const candidate = sectionOf([
      caseOf("a", { caseHash: "other", passHatK: false, passed: 0, failed: 2 }),
      caseOf("new", { passHatK: false, passed: 0, failed: 2 }),
    ]);

    expect(check(stored, candidate).findings).toEqual([]);
  });

  it("cost, tokens and latency may take on the noise floor over the anchor, not more", () => {
    const stored = sectionOf([caseOf("a")]);
    const within = sectionOf([
      caseOf("a", { metrics: metricsOf({ usd: 1.03, tokens: 103, latencyMs: 1150 }) }),
    ]);
    const over = sectionOf([
      caseOf("a", { metrics: metricsOf({ usd: 1.04, tokens: 104, latencyMs: 1160 }) }),
    ]);

    expect(check(stored, within).findings).toEqual([]);
    expect(check(stored, over).findings.map((one) => one.metric)).toEqual([
      "cost",
      "tokens",
      "latency",
    ]);
  });

  it("the bound is the anchor's, not the file's: noise does not compound across saves", () => {
    // each save is 3 % over the file it replaces; the anchor never moved
    const anchor = { a: metricsOf() };
    const second = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 1.03 }) })], { anchor });
    const third = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 1.0609 }) })], { anchor });

    expect(check(second, third).findings.map((one) => one.metric)).toEqual(["cost"]);
  });

  it("a zero floor is no noise at all; a case the anchor has no metrics for is anchored at the file", () => {
    const stored = sectionOf([caseOf("a")], { anchor: {} });
    const slightly = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 1.001 }) })]);

    expect(
      ratchetOf(stored, slightly, {
        floor: { cost: 0, tokens: 0, latency: 0 },
        waivers: [],
      }).findings.map((one) => one.metric),
    ).toEqual(["cost"]);
    expect(check(stored, slightly).findings).toEqual([]);
  });

  it("only the cases both have are summed: a new expensive case does not count", () => {
    const stored = sectionOf([caseOf("a")]);
    const candidate = sectionOf([caseOf("a"), caseOf("new", { metrics: metricsOf({ usd: 100 }) })]);

    expect(check(stored, candidate).findings).toEqual([]);
  });

  it("the retry rate has no floor: none of it may be added", () => {
    const stored = sectionOf([caseOf("a")]);
    const worse = sectionOf([caseOf("a", { metrics: metricsOf({ retryRate: 0.1 }) })]);

    expect(check(stored, worse).findings.map((one) => one.metric)).toEqual(["retry-rate"]);
  });

  it("a signed waiver naming the metric allows its loosening, and is recorded as used", () => {
    const stored = sectionOf([caseOf("a")]);
    const worse = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 2 }) })]);

    const result = check(stored, worse, [waiver("cost")]);

    expect(result.findings).toEqual([]);
    expect(result.used.map((one) => one.recordId)).toEqual(["r-1"]);
    expect(check(stored, worse, [waiver("tokens")]).findings.map((one) => one.metric)).toEqual([
      "cost",
    ]);
  });

  it("the anchor stays while no waiver loosened it, takes new cases at what they measure, and is the candidate's after a waiver", () => {
    const stored = sectionOf([caseOf("a")]);
    const candidate = sectionOf([
      caseOf("a", { metrics: metricsOf({ usd: 1.02 }) }),
      caseOf("new", { metrics: metricsOf({ usd: 7 }) }),
    ]);

    expect(anchorAfter(stored, candidate, [])).toEqual({
      a: metricsOf(),
      new: metricsOf({ usd: 7 }),
    });
    expect(anchorAfter(stored, candidate, [waiver("cost")])).toEqual(candidate.anchor);
    expect(anchorAfter(undefined, candidate, [])).toEqual(candidate.anchor);
  });
});
