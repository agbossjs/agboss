/**
 * #1850 — what `recordOwedEffects` makes of a record (`owedRecordOf`), for every store the same: the waits of an ending tree
 * merged, each under its own lease, the later token of a lease before the earlier.
 */
import { describe, expect, it, vi } from "vitest";
import { historyRecordsOf } from "../../src/infrastructure/execution-history-export.js";
import {
  owedRecordOf,
  reportsAfterSave,
  withoutReports,
} from "../../src/infrastructure/execution-history-owed.js";
import { recordsWhere, removedExpired } from "../../src/infrastructure/in-memory-history-rows.js";
import {
  ExecutionHistoryStatus,
  InMemoryExecutionHistoryRepository,
  type ExecutionHistoryRecord,
  type OwedEffect,
  type OwedEffectsReport,
} from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { recordOf } from "../../src/testing/contracts/execution-history-data.js";

const PAYMENT: OwedEffect = { name: "pay-action", executionId: "child-1" };
const BOOKING: OwedEffect = { name: "book-action", executionId: "child-2" };
const reportOf = (
  effects: readonly OwedEffect[],
  fields: Partial<OwedEffectsReport> = {},
): OwedEffectsReport => ({
  leaseExecutionId: "e1",
  token: 1,
  waitsFor: "e1",
  effects,
  ...fields,
});
const running = recordOf("e1", { status: ExecutionHistoryStatus.Running });

/** The record after the reports, one after the other; a refused one changes nothing. */
const after = (...reports: readonly OwedEffectsReport[]): ExecutionHistoryRecord =>
  reports.reduce<ExecutionHistoryRecord>(
    (record, one) => owedRecordOf(record, one) ?? record,
    running,
  );

describe("#1850: owedRecordOf", () => {
  it("counts an effect two waits name once, and two runs of one action in one execution twice", () => {
    const below = { waitsFor: "child-2" };
    expect(
      after(reportOf([PAYMENT, PAYMENT]), reportOf([PAYMENT, BOOKING], below)).owedEffects,
    ).toEqual([PAYMENT, PAYMENT, BOOKING]);
    // match at index 0 is removed once so a second duplicate in next still counts
    expect(after(reportOf([PAYMENT]), reportOf([PAYMENT, PAYMENT], below)).owedEffects).toEqual([
      PAYMENT,
      PAYMENT,
    ]);
    // unmatched entry before a match must not remove the match from rest
    const OTHER: OwedEffect = { name: "ship-action", executionId: "child-3" };
    expect(
      after(reportOf([PAYMENT, BOOKING]), reportOf([OTHER, BOOKING], below)).owedEffects,
    ).toEqual([PAYMENT, BOOKING, OTHER]);
  });

  it("the first report of a later holder drops all the earlier one's waits, not those of another lease", () => {
    const other = { leaseExecutionId: "child-9", token: 1, waitsFor: "child-9" };
    const record = after(
      reportOf([PAYMENT], { waitsFor: "child-1" }),
      reportOf([PAYMENT], { waitsFor: "child-2" }),
      reportOf([BOOKING], other),
      reportOf([], { token: 2 }),
    );
    expect(record.owedEffects).toEqual([BOOKING]);
    expect(owedRecordOf(record, reportOf([PAYMENT]))).toBeUndefined();
    expect(owedRecordOf(record, reportOf([], other))).not.toHaveProperty("owedEffects");
  });

  it("names 50 at most, and keeps no more of a report", () => {
    const many = Array.from({ length: 60 }, (_, index) => ({
      ...PAYMENT,
      executionId: `c-${String(index)}`,
    }));
    const record = after(reportOf(many), reportOf([BOOKING], { waitsFor: "child-2" }));
    expect(record.owedEffects).toEqual(many.slice(0, 50));
    expect(record.owedEffectReports?.map((one) => one.effects.length)).toEqual([50, 1]);
  });

  it("keeps one empty report of a token however many waits ended", () => {
    const record = after(...["a", "b", "c"].map((waitsFor) => reportOf([], { waitsFor })));
    expect(record.owedEffectReports).toEqual([reportOf([], { waitsFor: "c" })]);
  });

  it("what an application reads and an export writes has no reports", async () => {
    const record = after(reportOf([PAYMENT]));
    expect(withoutReports(record)).toEqual({ ...running, owedEffects: [PAYMENT] });
    expect(withoutReports(running)).toBe(running);

    const history = new InMemoryExecutionHistoryRepository(new InMemoryDatabase());
    await history.save(running);
    await history.recordOwedEffects("acme", "e1", reportOf([PAYMENT]));
    const query = {
      tenantId: "acme",
      from: new Date(0),
      to: new Date("9999-01-01"),
      includeRunning: true,
    };
    const exported: ExecutionHistoryRecord[] = [];
    for await (const one of historyRecordsOf(history, query)) exported.push(one);
    expect(exported).toEqual([{ ...running, owedEffects: [PAYMENT] }]);
  });

  it("accepts Paused, refuses ended statuses, and keeps duplicate waits across leases", () => {
    const paused = recordOf("e1", { status: ExecutionHistoryStatus.Paused });
    const finished = recordOf("e1", { status: ExecutionHistoryStatus.Finished });
    expect(owedRecordOf(paused, reportOf([PAYMENT]))?.owedEffects).toEqual([PAYMENT]);
    expect(owedRecordOf(finished, reportOf([PAYMENT]))).toBeUndefined();

    const otherLease = reportOf([BOOKING], { leaseExecutionId: "e2", waitsFor: "e1" });
    const withBoth = after(
      reportOf([PAYMENT]),
      otherLease,
      reportOf([PAYMENT], { waitsFor: "e1" }),
    );
    expect(withBoth.owedEffectReports).toHaveLength(2);
    expect(withBoth.owedEffects).toEqual([BOOKING, PAYMENT]);

    // newIn when matched item is at index 0 vs later index
    const merged = after(
      reportOf([PAYMENT, BOOKING]),
      reportOf([BOOKING, PAYMENT], { waitsFor: "c2" }),
    );
    expect(merged.owedEffects).toEqual([PAYMENT, BOOKING]);
  });

  it("reportsAfterSave keeps the highest token per lease with empty effects while Running or Paused", () => {
    const paused = recordOf("e1", { status: ExecutionHistoryStatus.Paused });
    const finished = recordOf("e1", { status: ExecutionHistoryStatus.Finished });

    expect(reportsAfterSave(running, undefined)).toEqual({});
    expect(reportsAfterSave(finished, [reportOf([PAYMENT])])).toEqual({});

    const saved = reportsAfterSave(paused, [
      reportOf([PAYMENT], { token: 1, waitsFor: "first" }),
      reportOf([BOOKING], { token: 3, waitsFor: "winner" }),
      reportOf([PAYMENT], { token: 3, waitsFor: "tie-later" }),
      reportOf([PAYMENT], { token: 2, waitsFor: "lower" }),
      reportOf([BOOKING], { leaseExecutionId: "other", token: 5, waitsFor: "other-w" }),
    ]);
    expect(saved).toEqual({
      owedEffectReports: [
        { leaseExecutionId: "e1", token: 3, waitsFor: "winner", effects: [] },
        { leaseExecutionId: "other", token: 5, waitsFor: "other-w", effects: [] },
      ],
    });
  });
});

describe("in-memory-history-rows", () => {
  it("recordsWhere filters, sorts by startedAt then executionId, and returns deep copies", () => {
    const rows = new Map<string, ExecutionHistoryRecord>([
      ["k1", recordOf("e2", { startedAt: "2026-01-01T00:00:02.000Z" })],
      ["k2", recordOf("e3", { startedAt: "2026-01-01T00:00:01.000Z" })],
      ["k3", recordOf("e1", { startedAt: "2026-01-01T00:00:01.000Z" })],
      ["k4", recordOf("skip", { tenantId: "other", startedAt: "2026-01-01T00:00:00.000Z" })],
    ]);

    const found = recordsWhere(rows, (record) => record.tenantId === "acme");
    expect(found.map((record) => record.executionId)).toEqual(["e1", "e3", "e2"]);

    const [first] = found;
    if (first === undefined) throw new Error("expected a record");
    Object.assign(first, { tenantId: "mutated" });
    expect(rows.get("k3")?.tenantId).toBe("acme");
  });

  it("removedExpired skips running records, respects exact cutoffs, and applies per-workflow cutoffs", () => {
    const cutoff = new Date("2026-01-10T00:00:00.000Z");
    const wfCutoff = new Date("2026-01-20T00:00:00.000Z");
    const mk = (id: string, workflow: string, endedAt: string | undefined) =>
      recordOf(id, {
        workflow: { name: workflow, version: "1", startedVersion: "1", configHash: "h" },
        endedAt,
      });

    const rows = new Map<string, ExecutionHistoryRecord>([
      ["run", mk("run", "running-wf", undefined)],
      ["old", mk("old", "a", "2026-01-09T23:59:59.999Z")],
      ["at-cutoff", mk("at-cutoff", "a", "2026-01-10T00:00:00.000Z")],
      ["wf-old", mk("wf-old", "short", "2026-01-19T23:59:59.999Z")],
      ["wf-at", mk("wf-at", "short", "2026-01-20T00:00:00.000Z")],
    ]);

    // without cutoffsByWorkflow
    const first = removedExpired(rows, cutoff);
    expect(first).toBe(1);
    expect([...rows.keys()]).toEqual(["run", "at-cutoff", "wf-old", "wf-at"]);

    // with cutoffsByWorkflow: skips running records without consulting per-workflow cutoffs
    const cutoffs = new Map([["short", wfCutoff]]);
    const getSpy = vi.spyOn(cutoffs, "get");
    const second = removedExpired(rows, cutoff, cutoffs);
    expect(second).toBe(1);
    expect(getSpy).not.toHaveBeenCalledWith("running-wf");
    expect(getSpy).toHaveBeenCalledWith("short");
    expect([...rows.keys()]).toEqual(["run", "at-cutoff", "wf-at"]);
  });
});
