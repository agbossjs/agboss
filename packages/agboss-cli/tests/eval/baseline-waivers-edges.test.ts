/**
 * #864, #1467: the edges of a waiver — what counts as a metric record, the instant it stops being in force, a case
 * with no metrics, and the line between a metric that is worse than it was and one that is the same.
 */
import { describe, expect, it } from "vitest";
import { ChangeKind, type ApprovalLedgerEntry } from "@agboss/core/internal";
import {
  activeWaiversOf,
  baselineItemIdOf,
  expiredWaiverFindingsOf,
  metricsOfSection,
  type WaiverLedger,
} from "../../src/eval/baseline-waivers.js";
import { caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";

const NOW = new Date("2031-06-01T00:00:00Z");
const SUITE = "desk-eval-suite";

const ledgerOf = (
  recordId: string,
  over: Partial<ApprovalLedgerEntry> & { preLooseningMetric?: unknown },
): WaiverLedger => ({
  records: new Map([
    [
      recordId,
      {
        entry: {
          recordId,
          itemId: baselineItemIdOf(SUITE),
          itemKind: "baseline",
          surfaceHash: "s",
          previousRecordIds: [],
          changeKind: ChangeKind.Waiver,
          expiresAt: "2031-07-01T00:00:00Z",
          ...over,
        },
        signer: { status: "active" },
        batch: { timestamp: "2031-06-01T00:00:00Z" },
      },
    ],
  ]),
});

describe("what a waiver records of the metrics", () => {
  it.each([
    ["an array", [1]],
    ["null", null],
    ["a text", "much"],
    ["a number", 3],
    ["a text among the numbers", { cost: 1, tokens: "many" }],
    ["a number that is not one", { cost: Number.NaN }],
    ["a number that is infinite", { cost: Number.POSITIVE_INFINITY }],
  ])("is no waiver when the record is %s", (_name, preLooseningMetric) => {
    expect(activeWaiversOf(ledgerOf("r", { preLooseningMetric }), SUITE, NOW)).toEqual([]);
  });

  it("is a waiver for finite numbers only, and hands the metrics back as recorded", () => {
    const [active] = activeWaiversOf(
      ledgerOf("r", { preLooseningMetric: { cost: 1, tokens: 20 } }),
      SUITE,
      NOW,
    );

    expect(active).toEqual({
      recordId: "r",
      expiresAt: "2031-07-01T00:00:00Z",
      preLooseningMetric: { cost: 1, tokens: 20 },
    });
  });
});

describe("the instant a waiver stops being in force", () => {
  it("is its expiry: at that instant it is gone, a moment before it is in force", () => {
    const ledger = ledgerOf("r", {
      preLooseningMetric: { cost: 1 },
      expiresAt: "2031-06-01T00:00:00Z",
    });

    expect(activeWaiversOf(ledger, SUITE, new Date("2031-05-31T23:59:59.999Z"))).toHaveLength(1);
    expect(activeWaiversOf(ledger, SUITE, new Date("2031-06-01T00:00:00Z"))).toEqual([]);
  });
});

describe("the metrics of a section", () => {
  it("count a case that kept no metrics as zero, and a section with no case as a pass rate of 1 and a retry rate of 0", () => {
    const bare = caseOf("a", { metrics: undefined });

    expect(metricsOfSection(sectionOf([bare]))).toEqual({
      cost: 0,
      tokens: 0,
      latency: 0,
      "retry-rate": 0,
      "pass-rate": 1,
    });
    expect(metricsOfSection(sectionOf([]))).toEqual({
      cost: 0,
      tokens: 0,
      latency: 0,
      "retry-rate": 0,
      "pass-rate": 1,
    });
  });

  it("weigh each metric by the runs of a case, and take the retry rate over all the runs", () => {
    const section = sectionOf([
      caseOf("a", {
        executed: 3,
        metrics: metricsOf({ usd: 1, tokens: 10, latencyMs: 100, retryRate: 0 }),
      }),
      caseOf("b", {
        executed: 1,
        metrics: metricsOf({ usd: 5, tokens: 50, latencyMs: 500, retryRate: 1 }),
      }),
    ]);

    expect(metricsOfSection(section)).toEqual({
      cost: 8,
      tokens: 80,
      latency: 800,
      "retry-rate": 0.25,
      "pass-rate": 1,
    });
  });
});

describe("an expired waiver and the baseline it loosened", () => {
  const expired = (metric: string, was: number, section = sectionOf([caseOf("a")])) =>
    expiredWaiverFindingsOf(
      ledgerOf("r", { preLooseningMetric: { [metric]: was }, expiresAt: "2031-05-01T00:00:00Z" }),
      SUITE,
      section,
      NOW,
    );

  it("is a finding for a metric that is worse, naming what it was, what it is and when it expired", () => {
    expect(expired("cost", 2)).toEqual([]);
    expect(
      expired("cost", 2, sectionOf([caseOf("a", { metrics: metricsOf({ usd: 1.5 }) })])),
    ).toEqual([
      { recordId: "r", metric: "cost", was: 2, now: 3, expiredAt: "2031-05-01T00:00:00Z" },
    ]);
  });

  it("is none for a metric that is the same or better, whichever way better runs", () => {
    const section = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 1 }) })]);

    // cost: 1 x 2 runs = 2
    expect(expired("cost", 2, section)).toEqual([]);
    expect(expired("cost", 2, section)).toEqual([]);
    expect(expired("cost", 3, section)).toEqual([]);
    expect(expired("cost", 1, section)).toHaveLength(1);
    // pass rate: 1 of 1 passes
    expect(expired("pass-rate", 1, section)).toEqual([]);
    expect(expired("pass-rate", 1 + 1e-12, section)).toEqual([]);
    expect(expired("pass-rate", 0.5, section)).toEqual([]);
    expect(expired("pass-rate", 1.5, section)).toHaveLength(1);
  });

  it("draws the line at a part in a billion: the edge itself is not worse, a hair past it is", () => {
    const once = (usd: number) =>
      sectionOf([caseOf("a", { executed: 1, planned: 1, passed: 1, metrics: metricsOf({ usd }) })]);
    // cost: the recorded figure x (1 + 1e-9) + 1e-12 is the most that is not worse
    const edge = 1 * (1 + 1e-9) + 1e-12;

    expect(expired("cost", 1, once(edge))).toEqual([]);
    expect(expired("cost", 1, once(1 + 1e-9))).toEqual([]);
    expect(expired("cost", 1, once(edge + 1e-11))).toHaveLength(1);
    // pass rate: a recorded 1 + 1e-9 less 1e-9 is the pass rate of 1 itself: not worse
    expect(expired("pass-rate", 1 + 1e-9, sectionOf([caseOf("a")]))).toEqual([]);
    expect(expired("pass-rate", 1 + 2e-9, sectionOf([caseOf("a")]))).toHaveLength(1);
  });

  it("is a lower pass rate, and a metric the section has no figure for is no finding", () => {
    const failing = sectionOf([caseOf("a", { passHatK: false, passed: 0, failed: 2 })]);

    expect(expired("pass-rate", 1, failing)).toEqual([
      { recordId: "r", metric: "pass-rate", was: 1, now: 0, expiredAt: "2031-05-01T00:00:00Z" },
    ]);
    expect(expired("flakiness", 0, failing)).toEqual([]);
  });

  it("says nothing for a waiver still in force, one with no expiry, no ledger or no section", () => {
    const worse = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 9 }) })]);
    const base = { preLooseningMetric: { cost: 1 } };

    expect(expiredWaiverFindingsOf(ledgerOf("r", base), SUITE, worse, NOW)).toEqual([]);
    expect(
      expiredWaiverFindingsOf(ledgerOf("r", { ...base, expiresAt: undefined }), SUITE, worse, NOW),
    ).toEqual([]);
    expect(expiredWaiverFindingsOf(undefined, SUITE, worse, NOW)).toEqual([]);
    expect(
      expiredWaiverFindingsOf(
        ledgerOf("r", { ...base, expiresAt: "2031-05-01T00:00:00Z" }),
        SUITE,
        undefined,
        NOW,
      ),
    ).toEqual([]);
  });

  it("reads the instant of expiry as now: a waiver that expires at this moment is expired", () => {
    const worse = sectionOf([caseOf("a", { metrics: metricsOf({ usd: 9 }) })]);

    expect(
      expiredWaiverFindingsOf(
        ledgerOf("r", { preLooseningMetric: { cost: 1 }, expiresAt: NOW.toISOString() }),
        SUITE,
        worse,
        NOW,
      ),
    ).toHaveLength(1);
  });
});
