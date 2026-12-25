/**
 * Unit tests for `AuditLogReports` (`toolAnswerWithheld`, `callLeft`) and `CancelFoundHooks`
 * (`beforeEachStep`, `checkedStep`) in `src/app/lease-yields.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import { AuditLogReports, CancelFoundHooks } from "../../src/app/lease-yields.js";
import type { AuditLogWriter } from "../../src/app/audit-log-writer.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const LEASE = asFixture<ExecutionLease>({
  holderInstanceId: "inst-1",
  token: 7,
});

function writerWith(overrides: {
  recordToolAnswerWithheld?: ReturnType<typeof vi.fn>;
  recordCallLeft?: ReturnType<typeof vi.fn>;
}): AuditLogWriter {
  const recording = {
    recordToolAnswerWithheld: overrides.recordToolAnswerWithheld ?? vi.fn(() => Promise.resolve()),
    recordCallLeft: overrides.recordCallLeft ?? vi.fn(() => Promise.resolve()),
  };
  return asFixture<AuditLogWriter>({ recording: Promise.resolve(recording) });
}

describe("AuditLogReports: toolAnswerWithheld and callLeft", () => {
  it("records toolAnswerWithheld under the current holder lease", async () => {
    const recordToolAnswerWithheld = vi.fn(() => Promise.resolve());
    const writer = writerWith({ recordToolAnswerWithheld });
    const reports = new AuditLogReports();
    const report = asFixture<Parameters<AuditLogReports["toolAnswerWithheld"]>[1]>({
      tool: "lookup",
    });

    reports.held(LEASE);
    reports.toolAnswerWithheld(writer, report, "acme:root-1");
    await reports.settled();

    expect(recordToolAnswerWithheld).toHaveBeenCalledExactlyOnceWith(writer, report, {
      scopeKey: "acme:root-1",
      holderInstanceId: "inst-1",
      token: 7,
    });
  });

  it("skips callLeft when no lease is held, and records it with scopeKey/holder/token when held", async () => {
    const recordCallLeft = vi.fn(() => Promise.resolve());
    const writer = writerWith({ recordCallLeft });
    const reports = new AuditLogReports();
    const call = asFixture<Parameters<AuditLogReports["callLeft"]>[1]>({ name: "charge" });

    reports.callLeft(writer, call, "acme:root-1");
    await reports.settled();
    expect(recordCallLeft).not.toHaveBeenCalled();

    reports.held(LEASE);
    reports.callLeft(writer, call, "acme:root-1");
    await reports.settled();
    expect(recordCallLeft).toHaveBeenCalledExactlyOnceWith(writer, call, {
      scopeKey: "acme:root-1",
      holderInstanceId: "inst-1",
      token: 7,
    });
  });
});

class TestHooks extends CancelFoundHooks {
  check(entered: Promise<() => void>): Promise<() => void> {
    return this.checkedStep(entered);
  }
}

describe("CancelFoundHooks: beforeEachStep and checkedStep", () => {
  it("returns entered directly when no step check is registered", async () => {
    const hooks = new TestHooks();
    const leave = vi.fn();
    const entered = Promise.resolve(leave);

    const result = await hooks.check(entered);

    expect(result).toBe(leave);
    expect(leave).not.toHaveBeenCalled();
  });

  it("runs the registered check before returning leave, and releases and rethrows when it rejects", async () => {
    const hooks = new TestHooks();
    const leaveOk = vi.fn();
    const passed = vi.fn(() => Promise.resolve());
    hooks.beforeEachStep(passed);

    const result = await hooks.check(Promise.resolve(leaveOk));
    expect(passed).toHaveBeenCalledTimes(1);
    expect(result).toBe(leaveOk);
    expect(leaveOk).not.toHaveBeenCalled();

    const leaveFail = vi.fn();
    const refusal = new Error("stopped");
    hooks.beforeEachStep(() => Promise.reject(refusal));

    await expect(hooks.check(Promise.resolve(leaveFail))).rejects.toBe(refusal);
    expect(leaveFail).toHaveBeenCalledTimes(1);
  });
});
