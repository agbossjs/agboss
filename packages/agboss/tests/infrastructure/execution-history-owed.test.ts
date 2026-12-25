/**
 * #1850 — what `recordOwedEffects` makes of a record (`owedRecordOf`), for every store the same: the waits of an ending tree
 * merged, each under its own lease, the later token of a lease before the earlier.
 */
import { describe, expect, it } from "vitest";
import { historyRecordsOf } from "../../src/infrastructure/execution-history-export.js";
import { owedRecordOf, withoutReports } from "../../src/infrastructure/execution-history-owed.js";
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
});
