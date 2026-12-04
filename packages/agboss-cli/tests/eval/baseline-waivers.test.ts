/**
 * #864 (#1467 `ChangeKind.Waiver`): a waiver is in force while it is the head of its chain and its expiry is
 * ahead; after it expires the baseline must be restored.
 */
import { describe, expect, it } from "vitest";
import { ChangeKind, type ApprovalLedgerEntry } from "@agboss/core/internal";
import {
  activeWaiversOf,
  type WaiverLedger,
  baselineItemIdOf,
  expiredWaiverFindingsOf,
  metricsOfSection,
} from "../../src/eval/baseline-waivers.js";
import { caseOf, metricsOf, sectionOf } from "./baseline-fixtures.js";

const NOW = new Date("2031-06-01T00:00:00Z");

const entryOf = (
  over: Partial<ApprovalLedgerEntry> & { readonly recordId: string },
): ApprovalLedgerEntry => ({
  itemId: baselineItemIdOf("desk-eval-suite"),
  itemKind: "baseline",
  surfaceHash: "s",
  previousRecordIds: [],
  changeKind: ChangeKind.Waiver,
  ...over,
});

/** The records of a verified ledger by id: what the waivers are read from. */
const ledgerOf = (...entries: readonly ApprovalLedgerEntry[]): WaiverLedger => ({
  records: new Map(entries.map((entry) => [entry.recordId, { entry }])),
});

describe("#864: activeWaiversOf", () => {
  it("a waiver is in force until its expiry", () => {
    const ledger = ledgerOf(
      entryOf({
        recordId: "r-live",
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-07-01T00:00:00Z",
      }),
      entryOf({
        recordId: "r-over",
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-05-01T00:00:00Z",
      }),
    );

    expect(activeWaiversOf(ledger, "desk-eval-suite", NOW).map((one) => one.recordId)).toEqual([
      "r-live",
    ]);
  });

  it("one with no expiry, an unreadable one, another suite's and another kind of record are no waiver", () => {
    const ledger = ledgerOf(
      entryOf({ recordId: "r-open", preLooseningMetric: { cost: 1 } }),
      entryOf({ recordId: "r-bad", preLooseningMetric: "much", expiresAt: "2031-07-01T00:00:00Z" }),
      entryOf({ recordId: "r-date", preLooseningMetric: { cost: 1 }, expiresAt: "someday" }),
      entryOf({
        recordId: "r-other",
        itemId: baselineItemIdOf("other-eval-suite"),
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-07-01T00:00:00Z",
      }),
      entryOf({
        recordId: "r-kind",
        changeKind: ChangeKind.Structural,
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-07-01T00:00:00Z",
      }),
    );

    expect(activeWaiversOf(ledger, "desk-eval-suite", NOW)).toEqual([]);
    expect(activeWaiversOf(undefined, "desk-eval-suite", NOW)).toEqual([]);
  });

  it("only the head of a chain counts: a record a later one replaces is gone", () => {
    const ledger = ledgerOf(
      entryOf({
        recordId: "r-1",
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-07-01T00:00:00Z",
      }),
      entryOf({
        recordId: "r-2",
        previousRecordIds: ["r-1"],
        preLooseningMetric: { cost: 2 },
        expiresAt: "2031-08-01T00:00:00Z",
      }),
    );

    expect(activeWaiversOf(ledger, "desk-eval-suite", NOW).map((one) => one.recordId)).toEqual([
      "r-2",
    ]);
  });
});

describe("#864: metricsOfSection and expiredWaiverFindingsOf", () => {
  const section = sectionOf([
    caseOf("a", { metrics: metricsOf({ usd: 2, tokens: 200, latencyMs: 2000, retryRate: 0.5 }) }),
    caseOf("b", { passHatK: false, passed: 0, failed: 2 }),
  ]);

  it("totals over the cases, the way the ratchet reads them", () => {
    expect(metricsOfSection(section)).toEqual({
      cost: 6,
      tokens: 600,
      latency: 6000,
      "retry-rate": 0.25,
      "pass-rate": 0.5,
    });
  });

  it("a waiver that expired while the metric is still worse than it recorded is a finding, naming the metric", () => {
    const ledger = ledgerOf(
      entryOf({
        recordId: "r-1",
        preLooseningMetric: { cost: 3, "pass-rate": 0.5 },
        expiresAt: "2031-05-01T00:00:00Z",
      }),
    );

    expect(expiredWaiverFindingsOf(ledger, "desk-eval-suite", section, NOW)).toEqual([
      { recordId: "r-1", metric: "cost", was: 3, now: 6, expiredAt: "2031-05-01T00:00:00Z" },
    ]);
  });

  it("restored, in force, or with nothing to read: no finding", () => {
    const restored = ledgerOf(
      entryOf({
        recordId: "r-1",
        preLooseningMetric: { cost: 6 },
        expiresAt: "2031-05-01T00:00:00Z",
      }),
    );
    const live = ledgerOf(
      entryOf({
        recordId: "r-2",
        preLooseningMetric: { cost: 1 },
        expiresAt: "2031-07-01T00:00:00Z",
      }),
    );

    expect(expiredWaiverFindingsOf(restored, "desk-eval-suite", section, NOW)).toEqual([]);
    expect(expiredWaiverFindingsOf(live, "desk-eval-suite", section, NOW)).toEqual([]);
    expect(expiredWaiverFindingsOf(undefined, "desk-eval-suite", section, NOW)).toEqual([]);
    expect(expiredWaiverFindingsOf(live, "desk-eval-suite", undefined, NOW)).toEqual([]);
  });
});
