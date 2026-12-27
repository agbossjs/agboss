/**
 * Unit tests for `ReportingLease` (`src/app/lease-reporting.ts`): taken metadata and forwarding
 * of withheld tool answers and left outbound calls to the audit log writer under the held lease.
 */
import { describe, expect, it, vi } from "vitest";
import type { AuditLogWriter } from "../../src/app/audit-log-writer.js";
import type { ToolAnswerWithheldReport } from "../../src/app/audit-log.js";
import { ReportingLease } from "../../src/app/lease-reporting.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { asFixture } from "../helpers/as-fixture.js";

class TestReportingLease extends ReportingLease {
  static create(
    events: AuditLogWriter | undefined,
    tree: { readonly tenantId: string; readonly rootExecutionId: string },
    lease: Pick<ExecutionLease, "token" | "takenOverFrom">,
  ): TestReportingLease {
    return new TestReportingLease(events, tree, lease);
  }

  hold(lease: ExecutionLease): void {
    this.reports.held(lease);
  }

  settled(): Promise<void> {
    return this.reports.settled();
  }
}

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const HELD = asFixture<ExecutionLease>({ holderInstanceId: "inst-1", token: 9 });

describe("ReportingLease", () => {
  it("records token and previousToken on taken", () => {
    const fresh = TestReportingLease.create(undefined, TREE, {
      token: 4,
      takenOverFrom: undefined,
    });
    expect(fresh.taken).toStrictEqual({ token: 4, previousToken: undefined });

    const takenOver = TestReportingLease.create(undefined, TREE, {
      token: 5,
      takenOverFrom: { holderInstanceId: "old", token: 4 },
    });
    expect(takenOver.taken).toStrictEqual({ token: 5, previousToken: 4 });
  });

  it("forwards recordToolAnswerWithheld to the audit log writer under the lease scope", async () => {
    const recordToolAnswerWithheld = vi.fn(() => Promise.resolve());
    const writer = asFixture<AuditLogWriter>({
      recording: Promise.resolve({ recordToolAnswerWithheld }),
    });
    const lease = TestReportingLease.create(writer, TREE, {
      token: 9,
      takenOverFrom: undefined,
    });
    const report = asFixture<ToolAnswerWithheldReport>({ tool: "lookup" });

    lease.hold(HELD);
    lease.recordToolAnswerWithheld(report);
    await lease.settled();

    expect(recordToolAnswerWithheld).toHaveBeenCalledExactlyOnceWith(writer, report, {
      scopeKey: lease.scopeKey,
      holderInstanceId: "inst-1",
      token: 9,
    });
  });

  it("forwards recordCallLeft to the audit log writer under the lease scope", async () => {
    const recordCallLeft = vi.fn(() => Promise.resolve());
    const writer = asFixture<AuditLogWriter>({
      recording: Promise.resolve({ recordCallLeft }),
    });
    const lease = TestReportingLease.create(writer, TREE, {
      token: 9,
      takenOverFrom: undefined,
    });
    const call = asFixture<OutboundCallRecord>({ name: "charge" });

    lease.hold(HELD);
    lease.recordCallLeft(call);
    await lease.settled();

    expect(recordCallLeft).toHaveBeenCalledExactlyOnceWith(writer, call, {
      scopeKey: lease.scopeKey,
      holderInstanceId: "inst-1",
      token: 9,
    });
  });
});
