/**
 * #1611 AC2 — a takeover and a hand-over keep the hex `traceparent` of the span they were at in the audit
 * log (a `Keep` store: never `tracestate`, and what is no traceparent is dropped), and the link a pass
 * takes over with says why, with which token and from which.
 */
import { describe, expect, it } from "vitest";
import { recordedHandOver } from "../../src/app/handed-over.js";
import { handOverEventOf, recordTakeover } from "../../src/app/audit-log.js";
import type { AuditLogWriter } from "../../src/app/execution-leases.js";
import { reportTake, unreadTakeOf } from "../../src/app/take-report.js";
import { ExecutionLeaseLostError } from "../../src/app/lease-lost.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import type { FrameLease, FrameSpec } from "../../src/flow/context/frame.js";
import type { ExecutionLeaseTakeoverEvent } from "../../src/flow/observers/audit-log.js";
import {
  ExecutionAuditEventKind,
  HandOverSite,
  LeaseTakeoverReason,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { auditEventRecordOfJson } from "../../src/infrastructure/stored-history.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { takeoverLinkOf } from "../../src/tracing/takeover-link.js";
import { seconds } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { recordingLog } from "../helpers/log.js";

const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const LEASE: ExecutionLease = {
  tenantId: "acme",
  rootExecutionId: "root-1",
  holderInstanceId: "instance-2",
  token: 2,
  expiresAt: new Date("2026-01-05T09:00:30.000Z"),
  remaining: seconds(30),
  takenOverFrom: { holderInstanceId: "instance-1", token: 1 },
};

function auditLog() {
  const database = new InMemoryDatabase();
  const heard: ExecutionLeaseTakeoverEvent[] = [];
  const events: AuditLogWriter = {
    repository: new InMemoryExecutionAuditLogRepository(database),
    observer: new ExecutionObserverManager([
      { onExecutionLeaseTakeover: (event: ExecutionLeaseTakeoverEvent) => void heard.push(event) },
    ]),
    mask: (event) => Promise.resolve(event),
    log: recordingLog().log,
    clock: new VirtualClock(),
    recording: import("../../src/app/audit-log.js"),
  };
  return { events, heard, rows: database.executionAuditLog };
}

describe("AC2: a takeover's row keeps the traceparent of the span the lost pass got to", () => {
  it("reads it from the head checkpoint, only when the take is reported, and writes the hex only", async () => {
    const { events, heard, rows } = auditLog();

    await reportTake(events, LEASE, {
      reason: LeaseTakeoverReason.Recovered,
      traceparentOf: () => Promise.resolve(TRACEPARENT),
    });

    expect(heard[0]?.traceparent).toBe(TRACEPARENT);
    expect(rows[0]).toMatchObject({
      kind: ExecutionAuditEventKind.Takeover,
      traceparent: TRACEPARENT,
    });
    expect(JSON.stringify(rows)).not.toContain("tracestate");
  });

  it("a read that fails leaves it out: the takeover is recorded all the same", async () => {
    const { events, rows } = auditLog();

    await reportTake(events, LEASE, {
      reason: LeaseTakeoverReason.Recovered,
      traceparentOf: () => Promise.reject(new Error("the checkpointer is down")),
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("traceparent");
  });

  it("a take without the reader (an older flow) records none", async () => {
    const { events, rows } = auditLog();

    await recordTakeover(events, {
      tenantId: "acme",
      rootExecutionId: "root-1",
      leaseExecutionId: "root-1",
      scopeKey: "acme:root-1",
      token: 2,
      holderInstanceId: "instance-2",
      reason: LeaseTakeoverReason.Recovered,
    });

    expect(rows[0]).not.toHaveProperty("traceparent");
  });
});

describe("AC2: a hand-over's event and row carry the stopped step's traceparent", () => {
  const lease: FrameLease = {
    tenantId: "default",
    leaseExecutionId: "execution-1",
    scopeKey: "default:execution-1",
    token: 1,
    trustedUntil: Number.POSITIVE_INFINITY,
    isYielded: false,
    assertHeld: () => undefined,
    renewNow: () => Promise.resolve(),
    enterStep: () => Promise.resolve(() => undefined),
    recordHandOver: () => undefined,
  };

  it("the report has the frame's trace as a traceparent, and the event carries it", () => {
    const reports: Parameters<NonNullable<FrameLease["recordHandOver"]>>[0][] = [];
    const base = testFrame();
    const frame: FrameSpec = {
      ...base,
      execution: {
        ...base.execution,
        lease: { ...lease, recordHandOver: (report) => void reports.push(report) },
      },
      trace: {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        traceFlags: 1,
        tracestate: "v=1",
      },
    };

    recordedHandOver(
      new ExecutionLeaseLostError({ rootExecutionId: "execution-1" }),
      HandOverSite.Step,
      frame,
    );

    expect(reports[0]?.traceparent).toBe(TRACEPARENT);
    const event = handOverEventOf(reports[0] as never, {
      scopeKey: "s",
      holderInstanceId: "i",
      token: 1,
    });
    expect(event.traceparent).toBe(TRACEPARENT);
    expect(JSON.stringify(event)).not.toContain("v=1");
  });

  it("a step with no trace has none", () => {
    const reports: Parameters<NonNullable<FrameLease["recordHandOver"]>>[0][] = [];
    const base = testFrame();
    const frame: FrameSpec = {
      ...base,
      execution: {
        ...base.execution,
        lease: { ...lease, recordHandOver: (r) => void reports.push(r) },
      },
    };

    recordedHandOver(
      new ExecutionLeaseLostError({ rootExecutionId: "execution-1" }),
      HandOverSite.Step,
      frame,
    );

    expect(reports[0]?.traceparent).toBeUndefined();
  });
});

describe("AC2: the audit rows of a history read back with a valid traceparent, never refused for a bad one", () => {
  const row = (extra: object) => ({
    kind: ExecutionAuditEventKind.Takeover,
    occurredAt: "2026-01-05T09:00:00.000Z",
    tenantId: "acme",
    rootExecutionId: "root-1",
    executionId: "root-1",
    scopeKey: "acme:root-1",
    token: 2,
    holderInstanceId: "instance-2",
    reason: LeaseTakeoverReason.Recovered,
    ...extra,
  });

  it("keeps a valid one in a takeover and in a hand-over row, drops a malformed one, refuses neither", () => {
    expect(auditEventRecordOfJson(row({ traceparent: TRACEPARENT }))).toMatchObject({
      traceparent: TRACEPARENT,
    });
    for (const bad of ["garbage", `ff-${TRACEPARENT.slice(3)}`, 5, null, {}]) {
      const read = auditEventRecordOfJson(row({ traceparent: bad }));
      expect(read).not.toHaveProperty("traceparent", expect.anything());
    }
    const handedOver = {
      ...row({ traceparent: TRACEPARENT }),
      kind: ExecutionAuditEventKind.HandedOver,
      reason: "lease-lost",
      site: "step",
      step: { nodeId: "n", visitNumber: 1, idempotencyKey: "k" },
    };
    expect(auditEventRecordOfJson(handedOver)).toMatchObject({ traceparent: TRACEPARENT });
  });

  it("the takeover link names why, the new token and the one it took over from", () => {
    expect(
      takeoverLinkOf(TRACEPARENT, { reason: "recovered", token: 3, previousToken: 2 }),
    ).toEqual({
      traceparent: TRACEPARENT,
      kind: "lease-takeover",
      attributes: {
        "agboss.lease.reason": "recovered",
        "agboss.lease.token": 3,
        "agboss.lease.previous_token": 2,
      },
    });
  });

  it("a link with no facts has no attributes", () => {
    expect(takeoverLinkOf(TRACEPARENT)).toEqual({
      traceparent: TRACEPARENT,
      kind: "lease-takeover",
    });
  });
});

describe("unreadTakeOf", () => {
  it("keeps undefined as undefined and strips checkpointIdOf and traceparentOf from a take", () => {
    expect(unreadTakeOf(undefined)).toBeUndefined();
    expect(
      unreadTakeOf({
        reason: LeaseTakeoverReason.Recovered,
        rootExecutionId: "root-1",
        checkpointIdOf: () => Promise.resolve("cp-1"),
        traceparentOf: () => Promise.resolve(TRACEPARENT),
      }),
    ).toEqual({
      reason: LeaseTakeoverReason.Recovered,
      rootExecutionId: "root-1",
      checkpointIdOf: undefined,
      traceparentOf: undefined,
    });
  });
});
