/**
 * Unit tests for `src/app/outbound-call-late.ts` (#1843): fenced hand-over during `answerKept`
 * and `lookupKept`, `answersHold` losing its CAS, `settledBy` mismatch / missing row / unsettled row,
 * and `lookupKept` detecting a superseding attempt.
 */
import { describe, expect, it, vi } from "vitest";
import { answerKept, failedAfterSettlement, lookupKept } from "../../src/app/outbound-call-late.js";
import type { CallRun } from "../../src/app/outbound-call-parts.js";
import { currentFrame } from "../../src/flow/context/frame.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { frameworkLogOf, type Logger } from "../../src/infrastructure/logger.js";
import { OutboundCallEventOutcome } from "../../src/infrastructure/execution-audit-log.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call.repository.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { asFixture } from "../helpers/as-fixture.js";
import { outboundFrame } from "../helpers/outbound-frame.js";

async function makeRun(opts: { readonly held?: boolean } = {}) {
  const frame = outboundFrame();
  const { key } = await frame.keyIn("exec-1");
  const runKey = Object.assign({}, key, { idempotencyKey: "k-step" });
  const underWay = new Map<string, () => never>();
  const hold: { unknown?: Map<string, unknown> } = opts.held
    ? { unknown: new Map([[stepIdentityOf(runKey), {}]]) }
    : {};
  const record: OutboundCallRecord = asFixture<OutboundCallRecord>({
    tenantId: "default",
    rootExecutionId: "exec-1",
    executionId: "exec-1",
    name: "charge",
    target: "bank",
    operation: "transfer",
    idempotencyKey: "k-1",
    status: OutboundCallStatus.Pending,
    attempt: 2,
    attemptOwner: "owner-2",
    settlement: { outcome: "not-executed", settledAt: "2026-01-01T00:00:00.000Z" },
  });
  const realFrame = await frame.inFrame(key, () => Promise.resolve(currentFrame()));
  if (realFrame === undefined) throw new Error("expected frame");
  const captured = asFixture<CallRun<object, object>>({
    key: runKey,
    idempotencyKey: "k-1",
    options: { target: "bank", operation: "transfer", ttl: null },
    parts: {
      repository: frame.store,
      clock: frame.clock,
      log: frameworkLogOf(asFixture<Logger>(frame.logger), frame.clock),
    },
    frame: { ...realFrame, hold, underWay },
    answer: {},
  });
  return { frame, run: captured, record };
}

describe("outbound-call-late edge cases", () => {
  it("failedAfterSettlement returns false when row is missing, attempt differs, or row has no settlement", async () => {
    const { frame, run, record } = await makeRun();
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(undefined);
    expect(await failedAfterSettlement(run, { attempt: 2, owner: "owner-2" })).toBe(false);

    // attempt differs while owner matches and row IS settled -> still returns false
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce({
      ...record,
      attempt: 1,
      attemptOwner: "owner-2",
    });
    vi.spyOn(frame.store, "findAllByTenantIdAndRootExecutionId").mockResolvedValueOnce([
      { ...record, attempt: 1, attemptOwner: "owner-2" },
    ]);
    expect(await failedAfterSettlement(run, { attempt: 2, owner: "owner-2" })).toBe(false);

    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce({
      ...record,
      settlement: undefined,
    });
    expect(await failedAfterSettlement(run, { attempt: 2, owner: "owner-2" })).toBe(false);
    expect(frame.reports).toEqual([]);
  });

  it("answersHold does not emit Sent when settle returns false", async () => {
    const { frame, run } = await makeRun({ held: true });
    vi.spyOn(frame.store, "settle").mockResolvedValueOnce(false);
    vi.spyOn(frame.store, "markCompleted").mockResolvedValueOnce(false);
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(undefined);

    expect(await answerKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(false);
    expect(
      frame.reports.filter((report) => report.outcome === OutboundCallEventOutcome.Sent),
    ).toEqual([]);
  });

  it("answerKept replaces settlement on Fenced error and swallows replace failure while rethrowing Fenced", async () => {
    const { frame, run, record } = await makeRun();
    const fenced = new ExecutionError.Fenced({
      scopeKey: "default:exec-1",
      token: 1,
      observedToken: 2,
      tenantId: "default",
      leaseExecutionId: "exec-1",
    });
    vi.spyOn(frame.store, "markCompleted").mockRejectedValueOnce(fenced);
    const findSpy = vi
      .spyOn(frame.store, "findByTenantIdAndIdempotencyKey")
      .mockResolvedValue(record);
    const settleSpy = vi
      .spyOn(frame.store, "settle")
      .mockRejectedValueOnce(new Error("store down"));

    await expect(answerKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).rejects.toBe(
      fenced,
    );
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);

    // Non-fenced error does not attempt replacesSettlement
    const other = new Error("boom");
    vi.spyOn(frame.store, "markCompleted").mockRejectedValueOnce(other);
    await expect(answerKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).rejects.toBe(
      other,
    );
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);
  });

  it("lookupKept handles Fenced error (swallowing replace failure) and non-Fenced error", async () => {
    const { frame, run, record } = await makeRun();
    const fenced = new ExecutionError.Fenced({
      scopeKey: "default:exec-1",
      token: 1,
      observedToken: 2,
      tenantId: "default",
      leaseExecutionId: "exec-1",
    });
    vi.spyOn(frame.store, "markCompleted").mockRejectedValueOnce(fenced);
    const findSpy = vi
      .spyOn(frame.store, "findByTenantIdAndIdempotencyKey")
      .mockResolvedValue(record);
    const settleSpy = vi
      .spyOn(frame.store, "settle")
      .mockRejectedValueOnce(new Error("store down"));

    await expect(lookupKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).rejects.toBe(
      fenced,
    );
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);

    const other = new Error("boom");
    vi.spyOn(frame.store, "markCompleted").mockRejectedValueOnce(other);
    await expect(lookupKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).rejects.toBe(
      other,
    );
    expect(findSpy).toHaveBeenCalledTimes(1);
    expect(settleSpy).toHaveBeenCalledTimes(1);
  });

  it("lookupKept reports superseded only when a newer attempt exists", async () => {
    const { frame, run, record } = await makeRun();
    vi.spyOn(frame.store, "markCompleted").mockResolvedValue(false);
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValue(undefined);

    // same attempt -> false, not superseded
    vi.spyOn(frame.store, "findByKey").mockResolvedValueOnce({ ...record, attempt: 2 });
    expect(await lookupKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(false);
    expect(
      frame.reports.filter(
        (report) => report.outcome === OutboundCallEventOutcome.AttemptSuperseded,
      ),
    ).toEqual([]);

    // missing row -> false, not superseded
    vi.spyOn(frame.store, "findByKey").mockResolvedValueOnce(undefined);
    expect(await lookupKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(false);
    expect(
      frame.reports.filter(
        (report) => report.outcome === OutboundCallEventOutcome.AttemptSuperseded,
      ),
    ).toEqual([]);

    // newer attempt -> reports AttemptSuperseded and logs error, still returns false
    vi.spyOn(frame.store, "findByKey")
      .mockResolvedValueOnce({ ...record, attempt: 3 })
      .mockResolvedValueOnce({ ...record, attempt: 3 });
    expect(await lookupKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(false);
    expect(frame.reports.map((report) => report.outcome)).toContain(
      OutboundCallEventOutcome.AttemptSuperseded,
    );
    expect(frame.logger.entries.map((entry) => entry.code)).toContain("outbound-call.superseded");
  });

  it("replacesSettlement does not tell or log when settle loses its compare-and-set", async () => {
    const { frame, run, record } = await makeRun();
    vi.spyOn(frame.store, "markCompleted").mockResolvedValueOnce(false);
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(record);
    vi.spyOn(frame.store, "settle").mockResolvedValueOnce(false);

    expect(await answerKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(false);
    expect(
      frame.reports.filter(
        (report) => report.outcome === OutboundCallEventOutcome.AnsweredAfterSettlement,
      ),
    ).toEqual([]);
    expect(
      frame.logger.entries.filter(
        (entry) => entry.code === "outbound-call.answered-after-settlement",
      ),
    ).toEqual([]);
  });

  it("reports status and attempt and logs exact message when answer replaces settlement", async () => {
    const { frame, run, record } = await makeRun();
    vi.spyOn(frame.store, "markCompleted").mockResolvedValueOnce(false);
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(record);
    vi.spyOn(frame.store, "settle").mockResolvedValueOnce(true);

    expect(await answerKept(run, { attempt: 2, owner: "owner-2" }, '{"ok":true}')).toBe(true);
    expect(frame.reports).toContainEqual(
      expect.objectContaining({
        outcome: OutboundCallEventOutcome.AnsweredAfterSettlement,
        status: OutboundCallStatus.Completed,
        attempt: 2,
      }),
    );
    expect(frame.logger.entries).toContainEqual(
      expect.objectContaining({
        code: "outbound-call.answered-after-settlement",
        level: "error",
        message: `outbound call "${run.key.name}" (transfer on bank, key k-1) attempt 2 was answered after an operator had settled it as not-executed: bank says that it was carried out; the answer is kept — check what was done on the operator's word`,
      }),
    );
  });

  it("reports status and attempt and logs exact message when settled attempt fails for certain", async () => {
    const { frame, run, record } = await makeRun();
    const executedRecord: OutboundCallRecord = {
      ...record,
      status: OutboundCallStatus.Pending,
      settlement: { outcome: "executed", settledAt: "2026-01-01T00:00:00.000Z" },
    };
    vi.spyOn(frame.store, "findByTenantIdAndIdempotencyKey").mockResolvedValueOnce(executedRecord);

    expect(await failedAfterSettlement(run, { attempt: 2, owner: "owner-2" })).toBe(true);
    expect(frame.reports).toContainEqual(
      expect.objectContaining({
        outcome: OutboundCallEventOutcome.AnsweredAfterSettlement,
        status: OutboundCallStatus.Pending,
        attempt: 2,
      }),
    );
    expect(frame.logger.entries).toContainEqual(
      expect.objectContaining({
        code: "outbound-call.answered-after-settlement",
        level: "error",
        message: `outbound call "${run.key.name}" (transfer on bank, key k-1) attempt 2 was answered after an operator had settled it as executed: bank says that it was not carried out; the operator's word is kept — check what was done on the operator's word`,
      }),
    );
  });
});
