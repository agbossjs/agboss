/** #1467 / #864 — the baseline item of the ledger is kept under verification: a fork, a revoked signer, a non-waiver are findings. */
import { describe, expect, it } from "vitest";
import { ChangeKind, LedgerCode, type VerifiedLedger } from "@agboss/core/internal";
import { baselineItemFindings } from "../../src/eval/baseline-gate.js";

const record = (
  recordId: string,
  over: { kind?: ChangeKind; revoked?: boolean; itemId?: string } = {},
) =>
  [
    recordId,
    {
      entry: {
        recordId,
        itemId: over.itemId ?? "baseline:desk",
        itemKind: "baseline",
        surfaceHash: "s",
        previousRecordIds: [],
        changeKind: over.kind ?? ChangeKind.Waiver,
      },
      batch: { timestamp: "2031-05-01T00:00:00Z" },
      signer: { status: over.revoked === true ? "revoked" : "active" },
    },
  ] as const;

const ledgerOf = (...records: (readonly [string, unknown])[]): VerifiedLedger =>
  ({ batches: [], findings: [], records: new Map(records) }) as never;

describe("baselineItemFindings", () => {
  it("is silent for one waiver of a live key, and for other suites' and other items' records", () => {
    const ledger = ledgerOf(
      record("r1"),
      record("r2", { itemId: "baseline:other", kind: ChangeKind.Structural }),
    );
    expect(baselineItemFindings(ledger, "desk")).toEqual([]);
  });

  it("names a head that is no waiver", () => {
    const found = baselineItemFindings(
      ledgerOf(record("r1", { kind: ChangeKind.Structural })),
      "desk",
    );
    expect(found.map((one) => [one.code, one.recordId])).toEqual([[LedgerCode.Stale, "r1"]]);
  });

  it("names a head a revoked key signed", () => {
    const found = baselineItemFindings(ledgerOf(record("r1", { revoked: true })), "desk");
    expect(found.map((one) => [one.code, one.recordId])).toEqual([[LedgerCode.Revoked, "r1"]]);
  });

  it("names a fork, and each head's own faults", () => {
    const found = baselineItemFindings(
      ledgerOf(record("r1"), record("r2", { revoked: true })),
      "desk",
    );
    expect(found.map((one) => one.code)).toEqual([LedgerCode.Forked, LedgerCode.Revoked]);
    expect(found.map((one) => one.message)).toEqual([
      "[eval.approval-forked] baseline:desk has 2 approval heads: one signature that names them all closes it",
      "[eval.approval-signer-revoked] baseline:desk: record r2 was signed by a key since revoked: its waiver is void until a live approver signs it again",
    ]);
    expect(found[0]?.itemId).toBe("baseline:desk");
  });
});
